use serde::Deserialize;
use std::{sync::mpsc::Sender, time::Duration};
use tungstenite::{connect, Message};
use url::Url;

#[derive(Debug)]
pub enum PairEvent { Passcode(String), Connected, Failed(String), Closed }

#[derive(Deserialize)]
struct PairResponse {
    passcode: String,
    #[serde(rename = "hostToken")]
    host_token: String,
}

pub fn pair_and_wait(wss_url: &str, host_secret: &str, events: Sender<PairEvent>, repaint: eframe::egui::Context) {
    let result = run_pairing(wss_url, host_secret, &events);
    if let Err(error) = result { let _ = events.send(PairEvent::Failed(error)); }
    let _ = events.send(PairEvent::Closed);
    repaint.request_repaint();
}

fn run_pairing(wss_url: &str, host_secret: &str, events: &Sender<PairEvent>) -> Result<(), String> {
    let mut api = Url::parse(wss_url).map_err(|e| format!("Invalid signaling URL: {e}"))?;
    api.set_scheme("https").map_err(|_| "Could not convert WSS address to HTTPS.".to_owned())?;
    api.set_path("/api/pair");
    api.set_query(None); api.set_fragment(None);

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|e| format!("Could not create HTTPS client: {e}"))?;
    let response = client.post(api)
        .bearer_auth(host_secret)
        .json(&serde_json::json!({}))
        .send().map_err(|e| format!("Pairing request failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Pairing server rejected the request (HTTP {}). Check the host secret.", response.status()));
    }
    let pair: PairResponse = response.json().map_err(|e| format!("Invalid pairing response: {e}"))?;
    events.send(PairEvent::Passcode(pair.passcode.clone())).map_err(|e| e.to_string())?;

    let mut ws = Url::parse(wss_url).map_err(|e| e.to_string())?;
    ws.set_path("/ws"); ws.set_query(None); ws.set_fragment(None);
    let (mut socket, _) = connect(ws.as_str()).map_err(|e| format!("Could not open secure signaling connection: {e}"))?;
    socket.send(Message::Text(serde_json::json!({
        "type": "auth", "role": "host", "token": pair.host_token
    }).to_string().into())).map_err(|e| format!("Could not authenticate signaling socket: {e}"))?;

    loop {
        match socket.read().map_err(|e| format!("Signaling socket error: {e}"))? {
            Message::Text(text) => {
                let msg: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("Invalid signaling message: {e}"))?;
                if msg["type"] == "ready" {
                    events.send(PairEvent::Connected).map_err(|e| e.to_string())?;
                }
            }
            Message::Close(_) => break,
            Message::Ping(data) => socket.send(Message::Pong(data)).map_err(|e| e.to_string())?,
            _ => {}
        }
    }
    Ok(())
}
