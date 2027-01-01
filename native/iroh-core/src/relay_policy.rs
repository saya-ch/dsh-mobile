use crate::{parse_relay_urls, relay_mode_from_urls, ALPN_V1};
use anyhow::{bail, Result};
use iroh::endpoint::{
    presets, AfterHandshakeOutcome, BeforeConnectOutcome, Builder, Connection, EndpointHooks,
    Incoming,
};
use iroh::{Endpoint, EndpointAddr, RelayMode, RelayUrl, TransportAddr};
use std::str::FromStr;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum RelayPolicy {
    #[default]
    Mixed,
    CustomOnly,
    RelayOnly,
}

impl RelayPolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mixed => "mixed",
            Self::CustomOnly => "custom-only",
            Self::RelayOnly => "relay-only",
        }
    }
}

impl FromStr for RelayPolicy {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        match value {
            "mixed" => Ok(Self::Mixed),
            "custom-only" => Ok(Self::CustomOnly),
            "relay-only" => Ok(Self::RelayOnly),
            _ => bail!("unknown relay policy"),
        }
    }
}

/// Strict peers negotiate a single policy and cannot fall back to a legacy ALPN.
pub fn policy_alpn(policy: RelayPolicy) -> &'static [u8] {
    match policy {
        RelayPolicy::Mixed => ALPN_V1,
        RelayPolicy::CustomOnly => b"dsh-mobile-iroh/1/custom-only",
        RelayPolicy::RelayOnly => b"dsh-mobile-iroh/1/relay-only",
    }
}

fn strict_relays(urls: &[String]) -> Result<Vec<RelayUrl>> {
    let urls = parse_relay_urls(urls)?;
    if urls.is_empty() {
        bail!("strict relay policies require at least one custom relay");
    }
    let mut relays = Vec::with_capacity(urls.len());
    for url in urls {
        let url: RelayUrl = url.parse()?;
        let host = url.host_str().unwrap_or_default().trim_end_matches('.');
        if host.is_empty()
            || host == "iroh.link"
            || host.ends_with(".iroh.link")
            || host == "n0.computer"
            || host.ends_with(".n0.computer")
            || host == "iroh.network"
            || host.ends_with(".iroh.network")
            || host == "relay.saya.work"
        {
            bail!("strict relay policies require custom relay domains");
        }
        relays.push(url);
    }
    Ok(relays)
}

#[derive(Debug)]
struct StrictRoutes {
    policy: RelayPolicy,
    relays: Vec<RelayUrl>,
}

impl StrictRoutes {
    fn allows(&self, addr: &TransportAddr) -> bool {
        match addr {
            TransportAddr::Relay(url) => self.relays.contains(url),
            TransportAddr::Ip(_) => self.policy == RelayPolicy::CustomOnly,
            _ => false,
        }
    }
}

// iroh can dial an explicit relay even when it is absent from its home relay map.
// Check every address before iroh adds any of them to the remote path cache.
impl EndpointHooks for StrictRoutes {
    async fn before_connect<'a>(
        &'a self,
        remote: &'a EndpointAddr,
        alpn: &'a [u8],
    ) -> BeforeConnectOutcome {
        if alpn == policy_alpn(self.policy)
            && !remote.is_empty()
            && remote.addrs.iter().all(|addr| self.allows(addr))
        {
            BeforeConnectOutcome::Accept
        } else {
            BeforeConnectOutcome::Reject
        }
    }

    async fn after_handshake<'a>(&'a self, conn: &'a Connection) -> AfterHandshakeOutcome {
        if conn.alpn() == policy_alpn(self.policy)
            && conn
                .paths()
                .iter()
                .all(|path| self.allows(path.remote_addr()))
        {
            AfterHandshakeOutcome::Accept
        } else {
            AfterHandshakeOutcome::Reject {
                error_code: 1u32.into(),
                reason: b"relay policy mismatch".to_vec(),
            }
        }
    }
}

/// Strict callers supply explicit peer addresses and advertise only `policy_alpn`.
/// Keep address lookup disabled and the configured relay pool fixed after binding.
pub fn relay_builder(urls: &[String], policy: RelayPolicy) -> Result<Builder> {
    if policy == RelayPolicy::Mixed {
        let builder = Endpoint::builder(presets::N0);
        return Ok(match relay_mode_from_urls(urls)? {
            Some(mode) => builder.relay_mode(mode),
            None => builder,
        });
    }

    let relays = strict_relays(urls)?;
    let mut reports = iroh::endpoint::NetReportConfig::default();
    // Keep HTTPS latency measurement within the pool, but no HTTP portal probe.
    reports.captive_portal_check = false;
    let builder = Endpoint::builder(presets::Minimal)
        .clear_address_lookup()
        .dns_resolver(
            iroh::dns::DnsResolver::builder()
                .with_system_defaults()
                .disable_fallback()
                .build(),
        )
        .net_report_config(reports)
        .relay_mode(RelayMode::Custom(relays.iter().cloned().collect()))
        .hooks(StrictRoutes { policy, relays });
    Ok(match policy {
        RelayPolicy::RelayOnly => builder
            .clear_ip_transports()
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled),
        _ => builder,
    })
}

/// Check the actual incoming transport before accepting the handshake.
pub fn allow_incoming(incoming: &Incoming, urls: &[String], policy: RelayPolicy) -> bool {
    if policy == RelayPolicy::Mixed {
        return true;
    }
    let Ok(relays) = strict_relays(urls) else {
        return false;
    };
    StrictRoutes { policy, relays }.allows(&incoming.remote_addr().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::endpoint::ConnectWithOptsError;

    fn urls() -> Vec<String> {
        vec!["https://relay.example.invalid/".into()]
    }

    fn peer() -> iroh::EndpointId {
        iroh::SecretKey::from_bytes(&[7; 32]).public()
    }

    #[test]
    fn policies_parse_exactly_and_negotiate_separately() {
        assert_eq!(RelayPolicy::default(), RelayPolicy::Mixed);
        for policy in [
            RelayPolicy::Mixed,
            RelayPolicy::CustomOnly,
            RelayPolicy::RelayOnly,
        ] {
            assert_eq!(policy.as_str().parse::<RelayPolicy>().unwrap(), policy);
        }
        for bad in ["", "Mixed", "custom", "relay-only ", " custom-only", "n0"] {
            assert!(bad.parse::<RelayPolicy>().is_err());
        }
        assert_eq!(policy_alpn(RelayPolicy::Mixed), ALPN_V1);
        assert_ne!(
            policy_alpn(RelayPolicy::Mixed),
            policy_alpn(RelayPolicy::CustomOnly)
        );
        assert_ne!(
            policy_alpn(RelayPolicy::CustomOnly),
            policy_alpn(RelayPolicy::RelayOnly)
        );
    }

    #[test]
    fn strict_pools_reject_empty_and_official_domains() {
        for policy in [RelayPolicy::CustomOnly, RelayPolicy::RelayOnly] {
            assert!(relay_builder(&[], policy).is_err());
            for bad in [
                "https://use1-1.relay.n0.iroh.link/",
                "https://USE1-1.RELAY.N0.IROH.LINK.:8443/",
                "https://iroh.link/",
                "https://n0.computer/",
                "https://relay.n0.computer./",
                "https://relay.iroh.network/",
                "https://iroh.network./",
                "https://RELAY.SAYA.WORK.:8443/",
                "n0",
                "",
            ] {
                assert!(relay_builder(&[bad.into()], policy).is_err(), "{bad}");
            }
        }
        // Do not confuse suffix lookalikes with the actual official domains.
        assert!(strict_relays(&["https://not-iroh.link.example/".into()]).is_ok());
        assert_eq!(
            strict_relays(&[urls()[0].clone(), urls()[0].clone()])
                .unwrap()
                .len(),
            1
        );
        assert!(relay_builder(&[], RelayPolicy::Mixed).is_ok());
        assert!(relay_builder(
            &["https://use1-1.relay.n0.iroh.link/".into()],
            RelayPolicy::Mixed
        )
        .is_ok());
    }

    #[tokio::test]
    async fn strict_hook_blocks_id_only_pool_escape_and_wrong_protocol() {
        for policy in [RelayPolicy::CustomOnly, RelayPolicy::RelayOnly] {
            let routes = StrictRoutes {
                policy,
                relays: strict_relays(&urls()).unwrap(),
            };
            let allowed = EndpointAddr::new(peer()).with_relay_url(urls()[0].parse().unwrap());
            assert!(matches!(
                routes.before_connect(&allowed, policy_alpn(policy)).await,
                BeforeConnectOutcome::Accept
            ));
            for remote in [
                EndpointAddr::new(peer()),
                EndpointAddr::new(peer())
                    .with_relay_url("https://outside.example/".parse().unwrap()),
                allowed
                    .clone()
                    .with_relay_url("https://use1-1.relay.n0.iroh.link./".parse().unwrap()),
            ] {
                assert!(matches!(
                    routes.before_connect(&remote, policy_alpn(policy)).await,
                    BeforeConnectOutcome::Reject
                ));
            }
            assert!(matches!(
                routes.before_connect(&allowed, ALPN_V1).await,
                BeforeConnectOutcome::Reject
            ));
            let ip = TransportAddr::Ip("127.0.0.1:1234".parse().unwrap());
            assert_eq!(routes.allows(&ip), policy == RelayPolicy::CustomOnly);
            assert!(!routes.allows(&TransportAddr::Relay(
                "https://outside.example/".parse().unwrap()
            )));
        }
    }

    #[tokio::test]
    async fn bound_endpoints_disable_discovery_and_relay_only_ip_sockets() {
        for policy in [RelayPolicy::CustomOnly, RelayPolicy::RelayOnly] {
            let ep = relay_builder(&urls(), policy)
                .unwrap()
                .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
                .alpns(vec![policy_alpn(policy).to_vec()])
                .bind()
                .await
                .unwrap();
            assert!(ep.address_lookup().unwrap().is_empty());
            assert_eq!(
                ep.bound_sockets().is_empty(),
                policy == RelayPolicy::RelayOnly
            );
            // Rejection happens synchronously before resolving or emitting a peer packet.
            for remote in [
                EndpointAddr::new(peer()),
                EndpointAddr::new(peer())
                    .with_relay_url("https://outside.example/".parse().unwrap()),
            ] {
                assert!(matches!(
                    ep.connect_with_opts(
                        remote,
                        policy_alpn(policy),
                        iroh::endpoint::ConnectOptions::new()
                    )
                    .await,
                    Err(ConnectWithOptsError::LocallyRejected { .. })
                ));
            }
            assert!(ep.remote_info(peer()).await.is_none());
            ep.close().await;
        }
    }

    #[tokio::test]
    async fn incoming_ip_is_allowed_only_for_custom_only() {
        let mut builder = relay_builder(&urls(), RelayPolicy::CustomOnly)
            .unwrap()
            .clear_relay_transports()
            .clear_ip_transports()
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled);
        builder = builder
            .bind_addr("127.0.0.1:0".parse::<std::net::SocketAddr>().unwrap())
            .unwrap();
        let server = builder
            .alpns(vec![policy_alpn(RelayPolicy::CustomOnly).to_vec()])
            .bind()
            .await
            .unwrap();
        let client = Endpoint::builder(presets::Minimal)
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .bind()
            .await
            .unwrap();
        let target = EndpointAddr::new(server.id()).with_ip_addr(server.bound_sockets()[0]);
        let dial = client
            .connect_with_opts(
                target,
                policy_alpn(RelayPolicy::CustomOnly),
                iroh::endpoint::ConnectOptions::new(),
            )
            .await
            .unwrap();
        let incoming = tokio::time::timeout(std::time::Duration::from_secs(5), server.accept())
            .await
            .unwrap()
            .unwrap();
        assert!(allow_incoming(&incoming, &urls(), RelayPolicy::CustomOnly));
        assert!(allow_incoming(&incoming, &[], RelayPolicy::Mixed));
        assert!(!allow_incoming(&incoming, &urls(), RelayPolicy::RelayOnly));
        assert!(!allow_incoming(&incoming, &[], RelayPolicy::CustomOnly));
        incoming.refuse();
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(5), dial)
                .await
                .unwrap()
                .is_err()
        );
        client.close().await;
        server.close().await;
    }
}

#[cfg(test)]
mod handshake_tests {
    use super::*;

    #[tokio::test]
    async fn strict_handshake_rejects_legacy_even_if_caller_advertises_it() {
        let urls = vec!["https://relay.example.invalid/".into()];
        let server = relay_builder(&urls, RelayPolicy::CustomOnly)
            .unwrap()
            .clear_relay_transports()
            .clear_ip_transports()
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .bind_addr("127.0.0.1:0".parse::<std::net::SocketAddr>().unwrap())
            .unwrap()
            .alpns(vec![ALPN_V1.to_vec()])
            .bind()
            .await
            .unwrap();
        let client = Endpoint::builder(presets::Minimal)
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .bind()
            .await
            .unwrap();
        let target = EndpointAddr::new(server.id()).with_ip_addr(server.bound_sockets()[0]);
        let connecting = client
            .connect_with_opts(target, ALPN_V1, iroh::endpoint::ConnectOptions::new())
            .await
            .unwrap();
        let (incoming, _outgoing) =
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                tokio::join!(async { server.accept().await.unwrap().await }, connecting)
            })
            .await
            .unwrap();
        assert!(incoming.is_err());
        client.close().await;
        server.close().await;
    }
}
