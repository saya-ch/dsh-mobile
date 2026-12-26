//! Bounded transport messages and private endpoint identity persistence.

pub mod i18n;
pub mod relay_health;

#[cfg(unix)]
mod unix_private;
#[cfg(windows)]
mod windows_private;

use anyhow::{bail, Context as _, Result};
use iroh::SecretKey;
use serde::{Deserialize, Serialize};
#[cfg(not(unix))]
use std::io::{ErrorKind, Write as _};
use std::path::Path;
#[cfg(not(unix))]
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

pub const ALPN: &[u8] = b"dsh-mobile-iroh/0";
/// Negotiated control protocol supporting seamless relay-to-n0 fallback.
pub const ALPN_V1: &[u8] = b"dsh-mobile-iroh/1";
pub const MAX_LINE: usize = 64 * 1024;
pub const MAX_UNPAIRED_LINE: usize = 512;
pub const WIRE_VERSION: u8 = 1;
pub const PAIR_NO_WINDOW: &str = "no-window";
pub const PAIR_EXPIRED: &str = "expired";
pub const PAIR_TOO_MANY_ATTEMPTS: &str = "too-many-attempts";
pub const PAIR_BAD_CODE: &str = "bad-code";
pub const PAIR_DEVICE_LIMIT: &str = "device-limit";

/// QUIC authenticates peers and prevents network replay; this protocol only
/// establishes authorization and discriminates raw proxy streams.
#[derive(Debug, PartialEq, Eq)]
pub enum Wire {
    Hello { name: String },
    Pair { code: String, name: String },
    Proxy,
    PairOk,
    HelloOk,
    PairFail { reason: String },
    RelayMigrate { relay_url: String },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    version: u8,
    #[serde(rename = "type")]
    kind: String,
    #[serde(
        default,
        deserialize_with = "present_text",
        skip_serializing_if = "Option::is_none"
    )]
    name: Option<String>,
    #[serde(
        default,
        deserialize_with = "present_text",
        skip_serializing_if = "Option::is_none"
    )]
    code: Option<String>,
    #[serde(
        default,
        deserialize_with = "present_text",
        skip_serializing_if = "Option::is_none"
    )]
    reason: Option<String>,
    #[serde(
        default,
        deserialize_with = "present_text",
        skip_serializing_if = "Option::is_none"
    )]
    relay_url: Option<String>,
}

fn present_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

pub const MAX_RELAY_URLS: usize = 8;

/// The encoded relay list has to fit the pairing descriptor.
pub const MAX_RELAY_TOTAL_BYTES: usize = 512;

/// Validate, normalise and deduplicate relay URLs. The result preserves caller
/// order and is bounded so a descriptor or CLI cannot grow the relay map forever.
///
/// Only domain names are accepted: an IP literal (v4 or v6) is refused because a
/// relay URL travels in pairing descriptors and would pin an address that the
/// operator cannot rename.
pub fn parse_relay_urls<I, S>(urls: I) -> Result<Vec<String>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let raw: Vec<String> = urls
        .into_iter()
        .map(|value| value.as_ref().trim().to_string())
        .collect();
    if raw.len() > MAX_RELAY_URLS {
        bail!("too many relay URLs (maximum {MAX_RELAY_URLS})");
    }
    let mut out: Vec<String> = Vec::new();
    for text in raw {
        let text = text.as_str();
        if text.is_empty() {
            bail!("relay URL must not be empty");
        }
        let parsed = text
            .parse::<iroh::RelayUrl>()
            .map_err(|_| anyhow::anyhow!("relay URL is not a valid URL"))?;
        if parsed.scheme() != "https" {
            bail!("relay URL must use https");
        }
        let host = parsed.host_str().unwrap_or_default();
        // A bracketed IPv6 literal keeps its brackets in the URL host part.
        let host = host.trim_start_matches('[').trim_end_matches(']');
        if host.parse::<std::net::IpAddr>().is_ok() {
            bail!("relay URL must use a domain name, not an IP address");
        }
        // A host whose last label is only digits is an address shorthand
        // (2130706433, 0177.0.0.1), never a relay domain name.
        if host.rsplit('.').next().is_some_and(|label| {
            !label.is_empty() && label.bytes().all(|byte| byte.is_ascii_digit())
        }) {
            bail!("relay URL must use a domain name, not an IP address");
        }
        if parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || parsed.path() != "/"
        {
            bail!("relay URL must be an https origin without credentials, path, query or fragment");
        }
        // Port 0 names no transport port at all: it is a configuration
        // mistake, not a relay the host could dial.
        if parsed.port() == Some(0) {
            bail!("relay URL must not name port 0");
        }
        let normalised = parsed.to_string();
        if !out.iter().any(|existing| existing == &normalised) {
            out.push(normalised);
        }
    }
    // The encoded relay list has to fit the pairing descriptor, so its total
    // size is bounded as well as its length.
    let total_bytes: usize = out.iter().map(|url| url.len()).sum();
    if total_bytes > MAX_RELAY_TOTAL_BYTES {
        bail!("relay URLs exceed the {MAX_RELAY_TOTAL_BYTES} byte budget");
    }
    Ok(out)
}

/// Build the relay mode for a non-empty list: the chosen relays join the stock
/// n0 relay map in one candidate pool, and iroh picks a path by latency. There
/// is no "preferred first" ordering. Discovery (n0 DNS/pkarr) remains enabled
/// because the sidecar is still bootstrapped from presets::N0.
pub fn relay_mode_from_urls(urls: &[String]) -> Result<Option<iroh::RelayMode>> {
    let urls = parse_relay_urls(urls.iter().map(String::as_str))?;
    if urls.is_empty() {
        return Ok(None);
    }
    let map = iroh::RelayMap::empty();
    for url in urls {
        let relay: iroh::RelayUrl = url
            .parse()
            .map_err(|_| anyhow::anyhow!("relay URL is not a valid URL"))?;
        map.insert(
            relay.clone(),
            std::sync::Arc::new(iroh::RelayConfig::from(relay)),
        );
    }
    map.extend(&iroh::RelayMode::Default.relay_map());
    Ok(Some(iroh::RelayMode::Custom(map)))
}

/// Whether `addr` carries traffic through one of the configured punch-only relays.
pub fn is_configured_relay(addr: &iroh::TransportAddr, configured: &[iroh::RelayUrl]) -> bool {
    match addr {
        iroh::TransportAddr::Relay(url) => configured.iter().any(|candidate| candidate == url),
        _ => false,
    }
}

/// Whether `url` belongs to iroh's built-in default n0 relay map.
pub fn is_default_n0_relay(url: &iroh::RelayUrl) -> bool {
    iroh::RelayMode::Default.relay_map().contains(url)
}

/// Validate a fallback target advertised in `Wire::RelayMigrate`: canonical
/// https domain URL, not in `excluded`, and present in iroh's default n0 map.
pub fn parse_n0_fallback_relay_url(
    relay_url: &str,
    excluded: &[iroh::RelayUrl],
) -> Result<iroh::RelayUrl> {
    let normalized = parse_relay_urls([relay_url])?;
    if normalized.len() != 1 || normalized[0] != relay_url {
        bail!("fallback relay URL is not canonical");
    }
    let parsed: iroh::RelayUrl = relay_url
        .parse()
        .map_err(|_| anyhow::anyhow!("fallback relay URL is not a valid URL"))?;
    if excluded.iter().any(|candidate| candidate == &parsed) {
        bail!("fallback relay URL is excluded");
    }
    if !is_default_n0_relay(&parsed) {
        bail!("fallback relay URL is not a default n0 relay");
    }
    Ok(parsed)
}

/// Validate names before storing or displaying them.
pub fn validate_device_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name != name.trim()
        || name.chars().count() > 64
        || name.chars().any(char::is_control)
    {
        bail!("device name requires 1..64 trimmed characters without controls");
    }
    Ok(())
}

/// Encode through the same validation used by the receiver.
pub fn encode_wire(message: &Wire) -> Result<String> {
    let (kind, name, code, reason, relay_url) = match message {
        Wire::Hello { name } => ("hello", Some(name.clone()), None, None, None),
        Wire::Pair { code, name } => ("pair", Some(name.clone()), Some(code.clone()), None, None),
        Wire::Proxy => ("proxy", None, None, None, None),
        Wire::PairOk => ("pair-ok", None, None, None, None),
        Wire::HelloOk => ("hello-ok", None, None, None, None),
        Wire::PairFail { reason } => ("pair-fail", None, None, Some(reason.clone()), None),
        Wire::RelayMigrate { relay_url } => {
            ("relay-migrate", None, None, None, Some(relay_url.clone()))
        }
    };
    let line = serde_json::to_string(&Message {
        version: WIRE_VERSION,
        kind: kind.into(),
        name,
        code,
        reason,
        relay_url,
    })?;
    decode_wire(&line)?;
    Ok(line)
}

/// Reject unknown versions, duplicate/unknown fields and invalid values.
pub fn decode_wire(line: &str) -> Result<Wire> {
    if line.len() > MAX_LINE {
        bail!("wire message exceeds byte limit");
    }
    let m: Message = serde_json::from_str(line).context("invalid wire message")?;
    if m.version != WIRE_VERSION {
        bail!("unsupported wire version");
    }
    match (m.kind.as_str(), m.name, m.code, m.reason, m.relay_url) {
        ("hello", Some(name), None, None, None) => {
            validate_device_name(&name)?;
            Ok(Wire::Hello { name })
        }
        ("pair", Some(name), Some(code), None, None) => {
            validate_device_name(&name)?;
            if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
                bail!("pairing code requires six ASCII digits");
            }
            Ok(Wire::Pair { code, name })
        }
        ("proxy", None, None, None, None) => Ok(Wire::Proxy),
        ("pair-ok", None, None, None, None) => Ok(Wire::PairOk),
        ("hello-ok", None, None, None, None) => Ok(Wire::HelloOk),
        ("pair-fail", None, None, Some(reason), None)
            if [
                PAIR_NO_WINDOW,
                PAIR_EXPIRED,
                PAIR_TOO_MANY_ATTEMPTS,
                PAIR_BAD_CODE,
                PAIR_DEVICE_LIMIT,
            ]
            .contains(&reason.as_str()) =>
        {
            Ok(Wire::PairFail { reason })
        }
        ("relay-migrate", None, None, None, Some(relay_url)) => {
            let normalized = parse_relay_urls([relay_url.as_str()])?;
            if normalized.len() != 1 || normalized[0] != relay_url {
                bail!("relay-migrate URL is not canonical");
            }
            Ok(Wire::RelayMigrate { relay_url })
        }
        _ => bail!("unsupported wire fields or message kind"),
    }
}

/// Render only the finite pairing failure codes.
pub fn pair_fail_text(code: &str) -> String {
    match code {
        PAIR_NO_WINDOW => i18n::t("主机未开启配对窗口", "the host has no pairing window open"),
        PAIR_EXPIRED => i18n::t("配对窗口已过期", "the pairing window has expired"),
        PAIR_TOO_MANY_ATTEMPTS => i18n::t("配对尝试次数超限", "too many pairing attempts"),
        PAIR_BAD_CODE => i18n::t("配对码不正确", "the pairing code is incorrect"),
        PAIR_DEVICE_LIMIT => i18n::t("已达配对设备数量上限", "paired-device limit reached"),
        _ => i18n::t("配对失败", "pairing failed"),
    }
    .to_string()
}

#[cfg(windows)]
fn restrict(path: &Path, mode: u32) -> Result<()> {
    if mode == 0o700 {
        windows_private::ensure_directory(path)?;
    } else {
        windows_private::verify_file(path)?;
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn restrict(_path: &Path, _mode: u32) -> Result<()> {
    bail!("private storage is unsupported on this platform")
}

#[cfg(windows)]
fn private_dir(dir: &Path) -> Result<()> {
    windows_private::ensure_directory(dir).context("private Windows data directory is not secure")
}

#[cfg(unix)]
fn private_dir(dir: &Path) -> Result<()> {
    unix_private::ensure_directory(dir).context("private POSIX directory owner/mode is unsafe")
}
#[cfg(not(any(unix, windows)))]
fn private_dir(_dir: &Path) -> Result<()> {
    bail!("private storage is unsupported on this platform")
}

/// Create a new private profile directory, or verify an existing one without
/// resetting its Windows ACL. Writable ancestors and reparse points fail closed.
pub fn create_private_directory(dir: &Path) -> Result<()> {
    private_dir(dir)
}

/// Read bounded private state. On Windows, DACL/owner and ancestor checks occur
/// before bytes are read through the same non-reparse file handle.
pub fn read_private_file(path: &Path, maximum: usize) -> std::io::Result<Vec<u8>> {
    #[cfg(windows)]
    {
        windows_private::read_file(path, maximum)
    }
    #[cfg(unix)]
    {
        unix_private::read_file(path, maximum)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported private storage platform",
        ))
    }
}

/// Open a verified nontruncating profile lock. Windows denies delete sharing
/// so its pathname cannot be removed or renamed while a host owns the handle.
pub fn open_private_lock_file(path: &Path) -> Result<std::fs::File> {
    private_dir(path.parent().unwrap_or_else(|| Path::new(".")))?;
    #[cfg(windows)]
    {
        Ok(windows_private::open_lock_file(path)?)
    }
    #[cfg(unix)]
    {
        Ok(unix_private::open_lock_file(path)?)
    }
    #[cfg(not(any(unix, windows)))]
    {
        bail!("unsupported private storage platform")
    }
}

#[cfg(windows)]
fn open_private_new(path: &Path) -> std::io::Result<std::fs::File> {
    windows_private::create_file(path)
}

#[cfg(not(any(windows, unix)))]
fn open_private_new(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Replace private state using an exclusive same-directory temporary file.
/// Unix permissions and Windows protected DACLs are supplied at creation.
#[cfg(not(unix))]
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    private_dir(dir)?;
    #[cfg(windows)]
    match windows_private::verify_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("existing Windows private state is not secure"),
    }
    let temp = dir.join(format!(
        ".iroh-{}-{}.tmp",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    replace_private_with_temp(path, bytes, &temp)
}

#[cfg(not(unix))]
fn replace_private_with_temp(path: &Path, bytes: &[u8], temp: &Path) -> Result<()> {
    let mut owned_temp = false;
    let result = (|| -> Result<()> {
        let mut file = open_private_new(temp).context("cannot create private temporary file")?;
        owned_temp = true;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(temp, path).context("cannot replace private state")?;
        restrict(path, 0o600)?;
        #[cfg(unix)]
        std::fs::File::open(path.parent().unwrap_or_else(|| Path::new(".")))?.sync_all()?;
        Ok(())
    })();
    if result.is_err() && owned_temp {
        let _ = std::fs::remove_file(temp);
    }
    result
}

/// Create an identity only for an absent file. Read, permission and corruption
/// errors preserve the existing file and fail explicitly.
#[cfg(not(unix))]
pub fn load_or_create_secret(path: &Path) -> Result<SecretKey> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata)
            if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() != 32 =>
        {
            bail!("identity key must be a regular 32-byte file, not a symbolic link");
        }
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("cannot inspect identity key"),
    }
    match read_private_file(path, 32) {
        Ok(bytes) => {
            let arr: [u8; 32] = bytes
                .try_into()
                .map_err(|_| anyhow::anyhow!("identity key must contain exactly 32 bytes"))?;
            if std::fs::symlink_metadata(path)?.file_type().is_symlink() {
                bail!("identity key must not be a symbolic link");
            }
            restrict(path, 0o600)?;
            Ok(SecretKey::from_bytes(&arr))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            private_dir(path.parent().unwrap_or_else(|| Path::new(".")))?;
            let key = SecretKey::generate();
            match open_private_new(path) {
                Ok(mut file) => {
                    file.write_all(&key.to_bytes())?;
                    file.sync_all()?;
                    Ok(key)
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                    load_or_create_secret(path)
                }
                Err(error) => Err(error).context("cannot create identity key"),
            }
        }
        Err(error) => Err(error).context("cannot read identity key"),
    }
}

/// Write private state relative to a verified POSIX parent descriptor.
#[cfg(unix)]
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    unix_private::write_file(path, bytes).context("cannot atomically write private POSIX state")
}

#[cfg(all(unix, test))]
fn replace_private_with_temp(path: &Path, bytes: &[u8], temp: &Path) -> Result<()> {
    if path.parent() != temp.parent() {
        bail!("private temporary must share its target parent");
    }
    unix_private::replace_with_name(
        path,
        bytes,
        temp.file_name().context("temporary requires basename")?,
    )
    .context("cannot replace private POSIX state")
}

/// Load only a verified private POSIX identity, creating one only when absent.
#[cfg(unix)]
pub fn load_or_create_secret(path: &Path) -> Result<SecretKey> {
    unix_private::load_secret(path).context("cannot load private POSIX identity")
}

/// Read one newline-terminated UTF-8 message without buffering past its bound
/// or consuming following proxy bytes. The caller supplies its deadline.
pub async fn read_line_bounded<R: AsyncRead + Unpin>(
    recv: &mut R,
    maximum: usize,
) -> Result<String> {
    let mut bytes = Vec::with_capacity(maximum.min(1024));
    let mut byte = [0u8; 1];
    loop {
        if recv.read(&mut byte).await? == 0 {
            bail!("control stream closed before newline");
        }
        if byte[0] == b'\n' {
            return String::from_utf8(bytes).context("control message is not UTF-8");
        }
        if bytes.len() == maximum {
            bail!("control message exceeds byte limit");
        }
        bytes.push(byte[0]);
    }
}

/// Write one bounded line without accepting embedded line delimiters.
pub async fn write_line<W: AsyncWrite + Unpin>(send: &mut W, line: &str) -> Result<()> {
    if line.len() > MAX_LINE || line.contains(['\r', '\n']) {
        bail!("invalid outgoing control line");
    }
    send.write_all(line.as_bytes()).await?;
    send.write_all(b"\n").await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn test_directory(label: &str) -> std::path::PathBuf {
        #[cfg(windows)]
        let parent = std::path::PathBuf::from(std::env::var_os("USERPROFILE").unwrap());
        #[cfg(not(windows))]
        let parent = std::env::temp_dir();
        let dir = parent.join(format!(".iroh-core-test-{}-{label}", std::process::id()));
        create_private_directory(&dir).unwrap();
        dir
    }
    /// The relay host policy the plugin, the Android app, the Windows client
    /// and this crate share: an address is never a relay host name, in any
    /// spelling.
    #[test]
    fn relay_hosts_follow_the_shared_address_policy() {
        // The same table the plugin, the Android app and the Windows client
        // assert. A relay origin never names an address, however it is spelled.
        const REJECTED: &[&str] = &[
            "https://2130706433./",
            "https://0177.0.0.1./",
            "https://1./",
            "https://relay.example.123./",
            "https://0x7f000001/",
            "https://0xdeadbeef/",
            "https://0x1ffffffff/",
            "https://relay.example.0x7f/",
            "https://1.2.3.4.5/",
            // A truncated hexadecimal address and a port that names no
            // transport are refused as well.
            "https://0x/",
            "https://relay.example.0x/",
            "https://relay.example.com:0/",
        ];
        const ACCEPTED: &[(&str, &str)] = &[
            ("https://0xzz/", "https://0xzz/"),
            ("https://0xzz.example.com/", "https://0xzz.example.com/"),
            ("https://relay.example.com./", "https://relay.example.com./"),
        ];
        for value in REJECTED {
            assert!(
                parse_relay_urls([*value]).is_err(),
                "accepted the address {value}"
            );
        }
        for (value, expected) in ACCEPTED {
            // A name that only looks like an address stays a name.
            assert_eq!(
                parse_relay_urls([*value]).unwrap(),
                vec![expected.to_string()],
                "refused the name {value}"
            );
        }
    }
    #[test]
    fn all_messages_round_trip() {
        for m in [
            Wire::Hello {
                name: "手机".into(),
            },
            Wire::Pair {
                code: "123456".into(),
                name: "phone".into(),
            },
            Wire::Proxy,
            Wire::PairOk,
            Wire::HelloOk,
            Wire::PairFail {
                reason: PAIR_BAD_CODE.into(),
            },
            Wire::PairFail {
                reason: PAIR_DEVICE_LIMIT.into(),
            },
            Wire::RelayMigrate {
                relay_url: "https://use1-1.relay.n0.iroh.link./".into(),
            },
        ] {
            assert_eq!(decode_wire(&encode_wire(&m).unwrap()).unwrap(), m);
        }
    }
    #[test]
    fn relay_migrate_and_fallback_helpers_fail_closed() {
        let n0_url = "https://use1-1.relay.n0.iroh.link./";
        let custom_url = "https://relay.saya.work/";
        let n0_parsed: iroh::RelayUrl = n0_url.parse().unwrap();
        let custom_parsed: iroh::RelayUrl = custom_url.parse().unwrap();

        assert!(is_default_n0_relay(&n0_parsed));
        assert!(!is_default_n0_relay(&custom_parsed));
        assert!(is_configured_relay(
            &iroh::TransportAddr::Relay(custom_parsed.clone()),
            std::slice::from_ref(&custom_parsed)
        ));
        assert!(!is_configured_relay(
            &iroh::TransportAddr::Relay(n0_parsed.clone()),
            std::slice::from_ref(&custom_parsed)
        ));
        assert!(!is_configured_relay(
            &iroh::TransportAddr::Ip("127.0.0.1:4433".parse().unwrap()),
            std::slice::from_ref(&custom_parsed)
        ));

        assert_eq!(
            parse_n0_fallback_relay_url(n0_url, std::slice::from_ref(&custom_parsed)).unwrap(),
            n0_parsed
        );
        assert!(parse_n0_fallback_relay_url(custom_url, &[]).is_err());
        assert!(parse_n0_fallback_relay_url(n0_url, &[n0_parsed]).is_err());
        assert!(parse_n0_fallback_relay_url("https://USE1-1.relay.n0.iroh.link./", &[]).is_err());
        assert!(
            parse_n0_fallback_relay_url("https://use1-1.relay.n0.iroh.link.:443/", &[]).is_err()
        );
        assert!(parse_n0_fallback_relay_url("http://use1-1.relay.n0.iroh.link./", &[]).is_err());
        assert!(parse_n0_fallback_relay_url("https://127.0.0.1/", &[]).is_err());
        assert!(
            parse_n0_fallback_relay_url("https://use1-1.relay.n0.iroh.link./path", &[]).is_err()
        );

        for line in [
            r#"{"version":1,"type":"relay-migrate"}"#,
            r#"{"version":1,"type":"relay-migrate","relay_url":"https://relay.saya.work"}"#,
            r#"{"version":1,"type":"relay-migrate","relay_url":"https://RELAY.SAYA.WORK/"}"#,
            r#"{"version":1,"type":"relay-migrate","relay_url":"https://127.0.0.1/"}"#,
            r#"{"version":1,"type":"relay-migrate","relay_url":"http://relay.saya.work/"}"#,
            r#"{"version":1,"type":"relay-migrate","relay_url":"https://relay.saya.work/path"}"#,
            r#"{"version":1,"type":"relay-migrate","relay_url":"https://relay.saya.work/","name":"phone"}"#,
            r#"{"version":1,"type":"hello","name":"phone","relay_url":"https://use1-1.relay.n0.iroh.link./"}"#,
            r#"{"version":1,"type":"pair","code":"123456","name":"phone","relay_url":"https://use1-1.relay.n0.iroh.link./"}"#,
            r#"{"version":1,"type":"proxy","relay_url":"https://use1-1.relay.n0.iroh.link./"}"#,
        ] {
            assert!(decode_wire(line).is_err(), "accepted {line}");
        }
        assert!(encode_wire(&Wire::RelayMigrate {
            relay_url: "https://relay.saya.work".into(),
        })
        .is_err());
    }
    #[test]
    fn unsafe_messages_fail_closed() {
        for line in [
            r#"{"type":"hello","name":"phone"}"#,
            r#"{"version":2,"type":"hello","name":"phone"}"#,
            r#"{"version":1,"type":"hello","name":"phone","unknown":1}"#,
            r#"{"version":1,"version":1,"type":"proxy"}"#,
            r#"{"version":1,"type":"proxy","name":"phone"}"#,
            r#"{"version":1,"type":"hello","name":" phone "}"#,
            r#"{"version":1,"type":"hello","name":"a\nb"}"#,
            r#"{"version":1,"type":"pair","name":"phone","code":"１２３４５６"}"#,
            r#"{"version":1,"type":"pair-fail","reason":"anything"}"#,
            r#"{"version":1,"type":"decision","id":"x","outcome":"allowed-once"}"#,
        ] {
            assert!(decode_wire(line).is_err(), "accepted {line}");
        }
        assert!(encode_wire(&Wire::Hello {
            name: "a".repeat(65)
        })
        .is_err());
        assert!(decode_wire(&" ".repeat(MAX_LINE + 1)).is_err());
        assert!(decode_wire(r#"{"version":1,"type":"hello-ok","name":null}"#).is_err());
    }
    #[test]
    fn corrupt_identity_is_not_replaced() {
        let dir = test_directory("corrupt");
        let path = dir.join("identity.key");
        std::fs::write(&path, b"broken").unwrap();
        assert!(load_or_create_secret(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"broken");
        assert!(load_or_create_secret(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn private_state_and_identity_survive_reloads() {
        let dir = test_directory("stable");
        let path = dir.join("identity.key");
        let first = load_or_create_secret(&path).unwrap();
        assert_eq!(
            load_or_create_secret(&path).unwrap().to_bytes(),
            first.to_bytes()
        );
        let state = dir.join("paired.json");
        write_private(&state, b"old").unwrap();
        write_private(&state, b"new").unwrap();
        assert_eq!(std::fs::read(&state).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&state).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn colliding_temporary_file_is_neither_truncated_nor_deleted() {
        let dir = test_directory("collision");
        let target = dir.join("paired.json");
        let temp = dir.join("collision.tmp");
        write_private(&target, b"old").unwrap();
        write_private(&temp, b"owned-by-another-writer").unwrap();
        assert!(replace_private_with_temp(&target, b"new", &temp).is_err());
        assert_eq!(read_private_file(&target, 64).unwrap(), b"old");
        assert_eq!(
            read_private_file(&temp, 64).unwrap(),
            b"owned-by-another-writer"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dangling_identity_symlink_is_rejected_without_recreation() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("iroh-key-link-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("identity.key");
        let missing = dir.join("missing");
        symlink(&missing, &path).unwrap();
        assert!(load_or_create_secret(&path).is_err());
        assert!(!missing.exists());
        assert!(std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn relay_urls_are_validated_deduplicated_and_join_the_n0_candidate_pool() {
        assert_eq!(
            parse_relay_urls(Vec::<String>::new()).unwrap(),
            Vec::<String>::new()
        );
        assert!(relay_mode_from_urls(&[]).unwrap().is_none());
        let urls = vec![
            "https://Relay.Example.com:443".to_string(),
            "https://relay.example.com/".to_string(),
            "https://relay.saya.work/".to_string(),
        ];
        assert_eq!(
            parse_relay_urls(urls.iter().map(String::as_str)).unwrap(),
            vec!["https://relay.example.com/", "https://relay.saya.work/"]
        );
        let mode = relay_mode_from_urls(&urls).unwrap().unwrap();
        let map = mode.relay_map();
        let custom: iroh::RelayUrl = "https://relay.saya.work/".parse().unwrap();
        assert!(map.contains(&custom));
        let n0: iroh::RelayUrl = "https://use1-1.relay.n0.iroh.link./".parse().unwrap();
        assert!(map.contains(&n0));
        for bad in [
            "http://relay.example.com/",
            "https://relay.example.com/path",
            "https://user@relay.example.com/",
            "https://relay.example.com/?q=1",
            "https://relay.example.com/#x",
            // IP literals are refused: only relay domain names are accepted.
            "https://127.0.0.1/",
            "https://203.0.113.9:7842/",
            "https://[2001:db8::1]/",
            "https://[::1]:7842/",
            // Address shorthands are addresses too, not domain names.
            "https://2130706433/",
            "https://0177.0.0.1/",
            "https://1/",
            // A numeric last label is never a domain name either.
            "https://relay.example.123/",
        ] {
            assert!(parse_relay_urls([bad]).is_err(), "{bad}");
        }
        // A domain with a port stays allowed.
        assert_eq!(
            parse_relay_urls(["https://relay.example.com:8443/"]).unwrap(),
            vec!["https://relay.example.com:8443/"]
        );
        // The bound is the raw list length, before deduplication.
        let too_many: Vec<String> = (0..=MAX_RELAY_URLS)
            .map(|i| format!("https://r{i}.example.com/"))
            .collect();
        assert!(parse_relay_urls(too_many.iter().map(String::as_str)).is_err());
        let repeated: Vec<String> = (0..=MAX_RELAY_URLS)
            .map(|_| "https://relay.example.com/".to_string())
            .collect();
        assert!(parse_relay_urls(repeated.iter().map(String::as_str)).is_err());
        // The encoded list is bounded so it still fits the pairing descriptor.
        let long_name =
            |index: usize| format!("https://relay-{index}-{}.example.com/", "n".repeat(60));
        let within: Vec<String> = (0..5).map(long_name).collect();
        assert_eq!(
            parse_relay_urls(within.iter().map(String::as_str))
                .unwrap()
                .len(),
            5
        );
        let oversized: Vec<String> = (0..6).map(long_name).collect();
        assert!(parse_relay_urls(oversized.iter().map(String::as_str)).is_err());
    }
}
