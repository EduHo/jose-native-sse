#pragma once

#ifdef RCT_NEW_ARCH_ENABLED
#import <RNNativeSseSpec/RNNativeSseSpec.h>

// New Architecture: events go out through the typed emitters codegen puts on
// NativeNativeSseSpecBase (emitOnOpen:, emitOnChunk:, …).
NS_ASSUME_NONNULL_BEGIN
@interface NativeSse : NativeNativeSseSpecBase <NativeNativeSseSpec>
@end
NS_ASSUME_NONNULL_END

#else

// Legacy bridge (RN 0.76–0.81 with the New Architecture turned off).
#import <React/RCTEventEmitter.h>

NS_ASSUME_NONNULL_BEGIN
@interface NativeSse : RCTEventEmitter
@end
NS_ASSUME_NONNULL_END

#endif
