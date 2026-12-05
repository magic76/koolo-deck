// A1 smoke harness — standalone ws_hub on :18318.
//
// Run: cargo run --bin ws_hub_smoke
// Then connect a WS client and send:
//   {"type":"terminal_init","sessionId":"smoke","cols":80,"rows":24,"cwd":"/tmp"}
// You should get {"type":"shell_spawned"} back, then any keystrokes are
// forwarded to the spawned zsh and output comes back as raw text frames.
// (Port :18317 collides with the running pty-server hook receiver.)

use std::net::SocketAddr;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let addr: SocketAddr = "127.0.0.1:18318".parse()?;
    eprintln!("[ws_hub_smoke] binding {addr}");
    app_lib::ws_hub::start(addr);
    tokio::signal::ctrl_c().await?;
    Ok(())
}
