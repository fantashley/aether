/** Imported first: a frame's policy can't stop WebRTC, which would reach the network. */
for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) Reflect.deleteProperty(globalThis, name);
export {};
