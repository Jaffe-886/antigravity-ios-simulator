// sim-input.m
//
// Antigravity iOS Simulator 无头 HID 输入转发原生助手（断连自愈 + 物理缓动增强版）
// 通过 stdin 接收 NDJSON 指令，合成 Indigo HID 消息并经由 SimulatorKit 的
// SimDeviceLegacyHIDClient 发送至目标模拟器，无需打开 Simulator.app。
//
// 核心增强：
// 1. Mach 端口失效 / 设备重启自动重连（gHidNeedsReconnect + 设备状态实时校验），彻底根治重启后点击静默失效
// 2. developerDir 静态缓存，消除重复 fork xcode-select 子进程开销
// 3. 坐标 [0, 1] 安全钳制 + 物理缓出滑动曲线（自然触发 UIScrollView 惯性减速）

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <mach/mach.h>
#import <mach/mach_time.h>
#import <malloc/malloc.h>
#import <math.h>
#import <stdatomic.h>
#import <libproc.h>
#import <sys/resource.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>

#pragma pack(push, 4)

typedef struct {
    unsigned int  msgh_bits;
    unsigned int  msgh_size;
    unsigned int  msgh_remote_port;
    unsigned int  msgh_local_port;
    unsigned int  msgh_voucher_port;
    unsigned int  msgh_id;
} IndigoMachHeader;

typedef struct {
    unsigned int field1;
    unsigned int field2;
    unsigned int field3;
    double xRatio;
    double yRatio;
    double field6;
    double field7;
    double field8;
    unsigned int field9;
    unsigned int field10;
    unsigned int field11;
    unsigned int field12;
    unsigned int field13;
    double field14;
    double field15;
    double field16;
    double field17;
    double field18;
} IndigoTouch;

typedef struct {
    unsigned int eventSource;
    unsigned int eventType;
    unsigned int eventTarget;
    unsigned int keyCode;
    unsigned int field5;
} IndigoButton;

typedef union {
    IndigoTouch touch;
    IndigoButton button;
    unsigned char raw[144];
} IndigoEvent;

typedef struct {
    unsigned int field1;
    unsigned long long timestamp;
    unsigned int field3;
    IndigoEvent event;
} IndigoPayload;

typedef struct {
    IndigoMachHeader header;
    unsigned int innerSize;
    unsigned char eventType;
    IndigoPayload payload;
} IndigoMessage;

#pragma pack(pop)

#define IndigoEventTypeButton 1
#define IndigoEventTypeTouch  2

#define ButtonEventSourceHomeButton 0x0
#define ButtonEventSourceLock       0x1
#define ButtonEventSourceSideButton 0xbb8
#define ButtonEventSourceSiri       0x400002
#define ButtonEventSourceApplePay   0x1f4

#define ButtonEventTargetHardware   0x33
#define ButtonEventTypeDown         0x1
#define ButtonEventTypeUp           0x2

typedef IndigoMessage *(*IndigoButtonFn)(int keyCode, int op, int target);
typedef IndigoMessage *(*IndigoKeyboardFn)(uint32_t usageCode, int op);
typedef IndigoMessage *(*IndigoMouseFn)(CGPoint *point0, CGPoint *point1, int target, int eventType, BOOL extra);

static inline double clamp01(double v) {
    if (isnan(v) || isinf(v)) return 0.5;
    return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
}

static void elog(NSString *fmt, ...) {
    va_list a; va_start(a, fmt);
    NSString *s = [[NSString alloc] initWithFormat:fmt arguments:a];
    va_end(a);
    NSData *d = [[s stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    [[NSFileHandle fileHandleWithStandardError] writeData:d];
}

static NSString *developerDir(void) {
    static NSString *cached = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        NSString *env = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
        if (env.length > 0) {
            cached = env;
            return;
        }
        NSTask *t = [NSTask new];
        t.launchPath = @"/usr/bin/xcode-select";
        t.arguments = @[@"-p"];
        NSPipe *p = [NSPipe pipe];
        t.standardOutput = p;
        @try { [t launch]; [t waitUntilExit]; } @catch (id e) {}
        NSString *s = [[NSString alloc] initWithData:p.fileHandleForReading.readDataToEndOfFile encoding:NSUTF8StringEncoding];
        s = [s stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        cached = s.length ? s : @"/Applications/Xcode.app/Contents/Developer";
    });
    return cached;
}

static id sharedServiceContext(void) {
    Class C = NSClassFromString(@"SimServiceContext");
    if (!C) { elog(@"[sim-input] SimServiceContext 缺失"); return nil; }
    SEL sel = @selector(sharedServiceContextForDeveloperDir:error:);
    NSError *err = nil;
    id (*fn)(Class, SEL, NSString *, NSError **) = (id (*)(Class, SEL, NSString *, NSError **))objc_msgSend;
    id ctx = fn(C, sel, developerDir(), &err);
    if (!ctx) elog(@"[sim-input] sharedServiceContext 失败: %@", err);
    return ctx;
}

static id defaultDeviceSet(id ctx) {
    SEL sel = @selector(defaultDeviceSetWithError:);
    NSError *err = nil;
    id (*fn)(id, SEL, NSError **) = (id (*)(id, SEL, NSError **))objc_msgSend;
    id ds = fn(ctx, sel, &err);
    if (!ds) elog(@"[sim-input] defaultDeviceSet 失败: %@", err);
    return ds;
}

static NSString *gTargetUDID = nil;
static NSString *gConnectedUDID = nil;
static id gConnectedDevice = nil;
static id gHidClient = nil;
static atomic_bool gHidNeedsReconnect = false;
static BOOL gFrameworksLoaded = NO;
static IndigoButtonFn gButtonFn = NULL;
static IndigoKeyboardFn gKeyboardFn = NULL;
static IndigoMouseFn gMouseFn = NULL;
static dispatch_queue_t gSendQueue = NULL;
static dispatch_queue_t gActionQueue = NULL;

static id findBootedDevice(id deviceSet) {
    NSArray *devices = [deviceSet valueForKey:@"devices"];
    id firstBooted = nil;
    for (id d in devices) {
        NSNumber *st = [d valueForKey:@"state"];
        if (st.intValue != 3) continue; // 3 == Booted
        NSString *udid = [[d valueForKey:@"UDID"] description];
        if (gTargetUDID.length) {
            if ([udid caseInsensitiveCompare:gTargetUDID] == NSOrderedSame) return d;
        }
        if (!firstBooted) firstBooted = d;
    }
    return gTargetUDID.length ? nil : firstBooted;
}

static BOOL ensureHID(void) {
    if (gHidClient) {
        BOOL broken = atomic_exchange(&gHidNeedsReconnect, false);
        NSNumber *devState = gConnectedDevice ? [gConnectedDevice valueForKey:@"state"] : nil;
        BOOL stillBooted = (devState && devState.intValue == 3);
        BOOL matchTarget = (!gTargetUDID.length || [gTargetUDID caseInsensitiveCompare:gConnectedUDID] == NSOrderedSame);
        if (!broken && stillBooted && matchTarget) {
            return YES;
        }
        gHidClient = nil;
        gConnectedDevice = nil;
        gConnectedUDID = nil;
    }

    if (!gFrameworksLoaded) {
        if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) {
            elog(@"[sim-input] 加载 CoreSimulator 失败: %s", dlerror());
            return NO;
        }
        NSString *devDir = developerDir();
        NSArray<NSString *> *candidates = @[
            // Xcode 26/27+ 新路径：Xcode.app/Contents/SharedFrameworks/SimulatorKit.framework
            [[devDir stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
            // 旧版 Xcode 路径：Xcode.app/Contents/Developer/Library/PrivateFrameworks/SimulatorKit.framework
            [devDir stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"],
            @"/Library/Developer/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
        ];
        void *kit = NULL;
        for (NSString *p in candidates) {
            kit = dlopen(p.fileSystemRepresentation, RTLD_NOW);
            if (kit) {
                elog(@"[sim-input] 已加载 SimulatorKit: %@", p);
                break;
            }
        }
        if (!kit) {
            elog(@"[sim-input] 加载 SimulatorKit 失败，已尝试路径: %@ (last err: %s)", candidates, dlerror());
            return NO;
        }
        gButtonFn = (IndigoButtonFn)dlsym(kit, "IndigoHIDMessageForButton");
        gKeyboardFn = (IndigoKeyboardFn)dlsym(kit, "IndigoHIDMessageForKeyboardArbitrary");
        gMouseFn = (IndigoMouseFn)dlsym(kit, "IndigoHIDMessageForMouseNSEvent");
        if (!gButtonFn || !gKeyboardFn || !gMouseFn) {
            elog(@"[sim-input] Indigo 符号查找失败");
            return NO;
        }
        gSendQueue = dispatch_queue_create("com.antigravity.ios-sim.input", DISPATCH_QUEUE_SERIAL);
        gActionQueue = dispatch_queue_create("com.antigravity.ios-sim.action", DISPATCH_QUEUE_SERIAL);
        gFrameworksLoaded = YES;
    }

    id ctx = sharedServiceContext(); if (!ctx) return NO;
    id ds  = defaultDeviceSet(ctx);  if (!ds)  return NO;
    id dev = findBootedDevice(ds);
    if (!dev) {
        elog(@"[sim-input] 未找到已启动的目标设备 (target=%@)", gTargetUDID ?: @"any");
        return NO;
    }

    Class clientCls = objc_lookUpClass("_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
    if (!clientCls) clientCls = NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient");
    if (!clientCls) { elog(@"[sim-input] 找不到 SimDeviceLegacyHIDClient"); return NO; }

    NSError *err = nil;
    id alloc = [clientCls alloc];
    SEL sel = @selector(initWithDevice:error:);
    id (*initFn)(id, SEL, id, NSError **) = (id (*)(id, SEL, id, NSError **))objc_msgSend;
    id client = initFn(alloc, sel, dev, &err);
    if (!client) { elog(@"[sim-input] 初始化 HID 客户端失败: %@", err); return NO; }
    gHidClient = client;
    gConnectedDevice = dev;
    gConnectedUDID = [[dev valueForKey:@"UDID"] description];
    atomic_store(&gHidNeedsReconnect, false);
    elog(@"[sim-input] HID 就绪 dev=%@ udid=%@", [dev valueForKey:@"name"], gConnectedUDID);
    return YES;
}

static void sendIndigo(IndigoMessage *msg) {
    if (!gHidClient || !msg) {
        if (msg) free(msg);
        return;
    }
    SEL sel = @selector(sendWithMessage:freeWhenDone:completionQueue:completion:);
    void (^cb)(NSError *) = ^(NSError *err) {
        if (err) {
            atomic_store(&gHidNeedsReconnect, true);
            elog(@"[sim-input] 发送失败 (已标记下次自动重连): %@", err);
        }
    };
    void (*sendFn)(id, SEL, IndigoMessage *, BOOL, dispatch_queue_t, void(^)(NSError *)) =
        (void (*)(id, SEL, IndigoMessage *, BOOL, dispatch_queue_t, void(^)(NSError *)))objc_msgSend;
    sendFn(gHidClient, sel, msg, YES, gSendQueue, cb);
}

static void sendTouch(double rawX, double rawY, BOOL down) {
    if (!gMouseFn) return;
    double xRatio = clamp01(rawX);
    double yRatio = clamp01(rawY);
    CGPoint pt = CGPointMake(xRatio, yRatio);
    int evtType = down ? ButtonEventTypeDown : ButtonEventTypeUp;
    IndigoMessage *seed = gMouseFn(&pt, NULL, 0x32, evtType, NO);
    if (!seed) return;

    size_t messageSize = sizeof(IndigoMessage) + sizeof(IndigoPayload);
    size_t stride = sizeof(IndigoPayload);
    IndigoMessage *msg = calloc(1, messageSize);
    msg->innerSize = (unsigned int)sizeof(IndigoPayload);
    msg->eventType = IndigoEventTypeTouch;
    msg->payload.field1 = 0x0000000b;
    msg->payload.timestamp = mach_absolute_time();

    memcpy(&msg->payload.event.touch, &seed->payload.event.touch, sizeof(IndigoTouch));
    msg->payload.event.touch.xRatio = xRatio;
    msg->payload.event.touch.yRatio = yRatio;

    void *first = &msg->payload;
    void *second = (void *)((uintptr_t)first + stride);
    memcpy(second, first, stride);
    IndigoPayload *secondP = (IndigoPayload *)second;
    secondP->event.touch.field1 = 0x00000001;
    secondP->event.touch.field2 = 0x00000002;

    free(seed);
    sendIndigo(msg);
}

static void sendButton(NSString *name, BOOL down) {
    if (!gButtonFn) return;
    int src = ButtonEventSourceHomeButton;
    if      ([name isEqualToString:@"home"]) src = ButtonEventSourceHomeButton;
    else if ([name isEqualToString:@"lock"]) src = ButtonEventSourceLock;
    else if ([name isEqualToString:@"side"]) src = ButtonEventSourceSideButton;
    else if ([name isEqualToString:@"siri"]) src = ButtonEventSourceSiri;
    else if ([name isEqualToString:@"applepay"]) src = ButtonEventSourceApplePay;
    else return;
    int op = down ? ButtonEventTypeDown : ButtonEventTypeUp;
    IndigoMessage *m = gButtonFn(src, op, ButtonEventTargetHardware);
    sendIndigo(m);
}

static void sendKey(uint32_t keyCode, BOOL down) {
    if (!gKeyboardFn) return;
    int op = down ? ButtonEventTypeDown : ButtonEventTypeUp;
    IndigoMessage *m = gKeyboardFn(keyCode, op);
    sendIndigo(m);
}

static void sendKeyTap(uint32_t usage, NSArray *modifiers) {
    NSMutableArray *validModifiers = [NSMutableArray new];
    for (id value in modifiers ?: @[]) {
        if (![value respondsToSelector:@selector(unsignedIntValue)]) continue;
        NSNumber *usageNumber = @([value unsignedIntValue]);
        [validModifiers addObject:usageNumber];
        sendKey(usageNumber.unsignedIntValue, YES);
    }
    sendKey(usage, YES);
    usleep(12000);
    sendKey(usage, NO);
    for (NSInteger i = (NSInteger)validModifiers.count - 1; i >= 0; i--) {
        NSNumber *usageNumber = validModifiers[(NSUInteger)i];
        sendKey(usageNumber.unsignedIntValue, NO);
    }
}

static void sendSwipe(double rawX1, double rawY1, double rawX2, double rawY2, int durationMs, int steps) {
    double x1 = clamp01(rawX1), y1 = clamp01(rawY1);
    double x2 = clamp01(rawX2), y2 = clamp01(rawY2);
    if (steps < 2) steps = 2;
    if (steps > 60) steps = 60;
    if (durationMs < 50) durationMs = 50;
    if (durationMs > 3000) durationMs = 3000;
    useconds_t stepDelay = (useconds_t)((durationMs * 1000) / steps);
    sendTouch(x1, y1, YES);
    for (int i = 1; i <= steps; i++) {
        double linearT = (double)i / (double)steps;
        // 自然手指缓出曲线：起步干脆跨越拖拽阈值，收尾保留速度触发惯性
        double t = 1.0 - pow(1.0 - linearT, 1.65);
        double cx = x1 + (x2 - x1) * t;
        double cy = y1 + (y2 - y1) * t;
        usleep(stepDelay);
        sendTouch(cx, cy, YES);
    }
    usleep(12000);
    sendTouch(x2, y2, NO);
}

static void processEvent(NSDictionary *evt) {
    NSString *type = evt[@"type"];
    if ([type isEqualToString:@"target"]) {
        NSString *u = evt[@"udid"];
        gTargetUDID = (u && [u isKindOfClass:NSString.class] && u.length) ? u : nil;
        gHidClient = nil;
        gConnectedDevice = nil;
        gConnectedUDID = nil;
        ensureHID();
        return;
    }

    if (!ensureHID()) return;

    if ([type isEqualToString:@"touch"]) {
        NSString *phase = evt[@"phase"] ?: @"down";
        double x = [evt[@"x"] doubleValue];
        double y = [evt[@"y"] doubleValue];
        sendTouch(x, y, ![phase isEqualToString:@"up"]);
    } else if ([type isEqualToString:@"tap"]) {
        double x = [evt[@"x"] doubleValue];
        double y = [evt[@"y"] doubleValue];
        int hold = (int)([evt[@"hold"] doubleValue] ?: 70);
        sendTouch(x, y, YES);
        usleep((useconds_t)(hold * 1000));
        sendTouch(x, y, NO);
    } else if ([type isEqualToString:@"swipe"]) {
        double x1 = [evt[@"x1"] doubleValue];
        double y1 = [evt[@"y1"] doubleValue];
        double x2 = [evt[@"x2"] doubleValue];
        double y2 = [evt[@"y2"] doubleValue];
        int duration = (int)([evt[@"duration"] doubleValue] ?: 260);
        int steps = (int)([evt[@"steps"] doubleValue] ?: 16);
        sendSwipe(x1, y1, x2, y2, duration, steps);
    } else if ([type isEqualToString:@"button"]) {
        NSString *phase = evt[@"phase"] ?: @"down";
        sendButton(evt[@"name"] ?: @"home", [phase isEqualToString:@"down"]);
    } else if ([type isEqualToString:@"button-tap"]) {
        NSString *name = evt[@"name"] ?: @"home";
        sendButton(name, YES);
        usleep(80000);
        sendButton(name, NO);
    } else if ([type isEqualToString:@"key"]) {
        NSString *phase = evt[@"phase"] ?: @"down";
        sendKey((uint32_t)[evt[@"keyCode"] unsignedIntValue], [phase isEqualToString:@"down"]);
    } else if ([type isEqualToString:@"keyboard"]) {
        NSNumber *usage = evt[@"usage"];
        if (!usage) return;
        NSString *phase = evt[@"phase"] ?: @"down";
        sendKey(usage.unsignedIntValue, [phase isEqualToString:@"down"]);
    } else if ([type isEqualToString:@"key-tap"]) {
        NSNumber *usage = evt[@"usage"];
        if (!usage) return;
        NSArray *modifiers = [evt[@"modifiers"] isKindOfClass:NSArray.class] ? evt[@"modifiers"] : @[];
        sendKeyTap(usage.unsignedIntValue, modifiers);
    }
}

int main(int argc, const char **argv) {
    // 极速内核级物理内存统计模式：直接通过 proc_pid_rusage 读取真实 phys_footprint（剔除 dyld 共享缓存重复计数，<3ms 返回）
    if (argc >= 2 && argv[1] && strcmp(argv[1], "--footprint") == 0) {
        unsigned long long totalBytes = 0;
        for (int i = 2; i < argc; i++) {
            pid_t pid = (pid_t)atoi(argv[i]);
            if (pid <= 0) continue;
            struct rusage_info_v4 ri;
            if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&ri) == 0) {
                totalBytes += ri.ri_phys_footprint;
            }
        }
        printf("%llu\n", totalBytes);
        return 0;
    }

    @autoreleasepool {
        if (argc > 1 && argv[1] && argv[1][0]) {
            gTargetUDID = [NSString stringWithUTF8String:argv[1]];
        }
        ensureHID();
        elog(@"[sim-input] ready");

        NSFileHandle *in = [NSFileHandle fileHandleWithStandardInput];
        NSMutableData *buf = [NSMutableData new];
        while (true) {
            NSData *chunk;
            @try { chunk = [in availableData]; } @catch (id e) { break; }
            if (chunk.length == 0) break;
            [buf appendData:chunk];
            while (true) {
                const char *bytes = (const char *)buf.bytes;
                NSUInteger len = buf.length;
                NSUInteger nl = NSNotFound;
                for (NSUInteger i = 0; i < len; i++) {
                    if (bytes[i] == '\n') { nl = i; break; }
                }
                if (nl == NSNotFound) break;
                NSData *line = [buf subdataWithRange:NSMakeRange(0, nl)];
                [buf replaceBytesInRange:NSMakeRange(0, nl + 1) withBytes:NULL length:0];
                if (line.length == 0) continue;
                id obj = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
                if ([obj isKindOfClass:NSDictionary.class]) {
                    NSDictionary *evt = (NSDictionary *)obj;
                    NSString *t = evt[@"type"];
                    if ([t isEqualToString:@"touch"] || [t isEqualToString:@"target"]) {
                        processEvent(evt);
                    } else {
                        if (!gActionQueue) ensureHID();
                        if (gActionQueue) {
                            dispatch_async(gActionQueue, ^{
                                processEvent(evt);
                            });
                        } else {
                            processEvent(evt);
                        }
                    }
                }
            }
        }
    }
    return 0;
}
