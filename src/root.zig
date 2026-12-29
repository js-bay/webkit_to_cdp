//! WebKit Inspector Relay to Chrome DevTools Protocol (CDP) bridge library.
//!
//! Exports three layers with independent reuse boundaries:
//! - `plist`: pure binary plist encoder and decoder (zero I/O, zero platform APIs).
//! - `wir`: WebKit Inspector Relay client and strict target discovery over Unix domain sockets or TCP forwarders.
//! - `cdp`: bidirectional WebKit Inspector <-> CDP protocol bridge with pluggable `Relay` and `Frontend` interfaces.

pub const plist = @import("plist.zig");
pub const wir = @import("wir.zig");
pub const cdp = @import("cdp.zig");
pub const local_reply = @import("local_reply.zig");

test {
    _ = plist;
    _ = wir;
    _ = cdp;
    _ = @import("cdp_test.zig");
    _ = @import("cdp_local_reply_test.zig");
    _ = @import("fuzz_tests.zig");
}
