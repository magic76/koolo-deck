// Local headless test harness. Start with scripts/browser-test.sh.
use std::net::SocketAddr;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let addr: SocketAddr = "127.0.0.1:18318".parse()?;
    if std::env::var_os("CREW_DECK_BROWSER_TEST").is_none() {
        return Err("Use scripts/browser-test.sh for isolated test state".into());
    }
    eprintln!("[ws_hub_smoke] binding {addr}");
    tokio::select! {
        result = app_lib::ws_hub::run(addr) => result?,
        result = tokio::signal::ctrl_c() => result?,
    }
    Ok(())
}
