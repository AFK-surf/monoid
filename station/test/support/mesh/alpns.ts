// The protocols a station's endpoint answers, by their names on the wire (Pion: station_mesh `alpns.pion`).
/// Between stations: requests alone, and requests with bytes after them.
export const PEER_ALPN = Buffer.from("stillfail/station/1");
export const PEER_BYTES_ALPN = Buffer.from("stillfail/station/2");
/// Members' devices.
export const ADMIN_ALPN = Buffer.from("stillfail/admin/1");
/// A port of another station's, forwarded.
export const PEER_HTTP_ALPN = Buffer.from("stillfail/http/1");
