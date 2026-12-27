use bytes::BytesMut;
use futures::FutureExt;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender, TryRecvError},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent},
    peer_connection::{
        PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
        RTCConfigurationBuilder, RTCIceGatheringState, RTCIceServer, RTCPeerConnectionState,
        RTCSessionDescription,
    },
    runtime::{channel, default_runtime, Receiver as WebRtcReceiver, Runtime, Sender as WebRtcSender},
};

#[derive(Clone)]
struct HostHandler {
    runtime: Arc<dyn Runtime>,
    gather_complete: WebRtcSender<()>,
    frame_receiver: Arc<Mutex<Option<WebRtcReceiver<BytesMut>>>>,
    channel_open: Arc<AtomicBool>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for HostHandler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gather_complete.try_send(());
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if state == RTCPeerConnectionState::Failed ||
            state == RTCPeerConnectionState::Closed {
            self.channel_open.store(false, Ordering::Relaxed);
        }
    }

    async fn on_data_channel(&self, data_channel: Arc<dyn DataChannel>) {
        let label = data_channel.label().await.unwrap_or_default();
        if label != "mirroweb-frames" {
            return;
        }
        let receiver_slot = self.frame_receiver.clone();
        let runtime = self.runtime.clone();
        let task_runtime = runtime.clone();
        let channel_open = self.channel_open.clone();
        runtime.spawn(Box::pin(async move {
            let mut frames = loop {
                if let Some(receiver) = receiver_slot.lock().ok().and_then(|mut slot| slot.take()) {
                    break receiver;
                }
                task_runtime.sleep(Duration::from_millis(10)).await;
            };
            let mut opened = false;
            let mut frame_id = 0u32;
            loop {
                if !opened {
                    match data_channel.poll().await {
                        Some(DataChannelEvent::OnOpen) => {
                            opened = true;
                            channel_open.store(true, Ordering::Relaxed);
                        }
                        Some(DataChannelEvent::OnClose) | None => break,
                        _ => {}
                    }
                } else {
                    futures::select! {
                        event = data_channel.poll().fuse() => {
                            match event {
                                Some(DataChannelEvent::OnClose) | None => break,
                                _ => {}
                            }
                        }
                        frame = frames.recv().fuse() => {
                            match frame {
                                Some(frame) => {
                                    let frame_bytes = frame.as_ref();
                                    if frame_bytes.len() > 4 * 1024 * 1024 {
                                        continue;
                                    }
                                    let chunk_count = frame_bytes.chunks(48 * 1024).len();
                                    let mut send_failed = false;
                                    for (index, chunk) in frame_bytes.chunks(48 * 1024).enumerate() {
                                        let mut packet = BytesMut::with_capacity(12 + chunk.len());
                                        packet.extend_from_slice(&frame_id.to_be_bytes());
                                        packet.extend_from_slice(&(index as u16).to_be_bytes());
                                        packet.extend_from_slice(&(chunk_count as u16).to_be_bytes());
                                        packet.extend_from_slice(&(frame_bytes.len() as u32).to_be_bytes());
                                        packet.extend_from_slice(chunk);
                                        if data_channel.send(packet).await.is_err() {
                                            send_failed = true;
                                            break;
                                        }
                                    }
                                    frame_id = frame_id.wrapping_add(1);
                                    if send_failed {
                                        break;
                                    }
                                }
                                None => break,
                            }
                        }
                    }
                }
            }
            channel_open.store(false, Ordering::Relaxed);
            let _ = data_channel.close().await;
            if let Ok(mut slot) = receiver_slot.lock() {
                *slot = Some(frames);
            }
        }));
    }
}

pub struct WebRtcBridge {
    offer_sender: Sender<String>,
    signal_receiver: Receiver<serde_json::Value>,
    frame_sender: WebRtcSender<BytesMut>,
    channel_open: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
}

impl WebRtcBridge {
    pub fn new(ice_servers: Vec<RTCIceServer>) -> Result<Self, String> {
        let runtime = default_runtime().ok_or_else(|| "WebRTC runtime is unavailable.".to_owned())?;
        let (offer_sender, offer_receiver) = mpsc::channel::<String>();
        let (signal_sender, signal_receiver) = mpsc::channel::<serde_json::Value>();
        let (frame_sender, frame_receiver) = channel::<BytesMut>(1);
        let frame_receiver = Arc::new(Mutex::new(Some(frame_receiver)));
        let channel_open = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let worker_open = channel_open.clone();
        let worker_runtime = runtime.clone();

        thread::Builder::new()
            .name("mirroweb-webrtc".to_owned())
            .spawn(move || {
                worker_runtime.block_on(Box::pin(async move {
                    let mut peer: Option<Arc<dyn PeerConnection>> = None;
                    while !worker_stop.load(Ordering::Relaxed) {
                        match offer_receiver.try_recv() {
                            Ok(offer_json) => {
                                worker_open.store(false, Ordering::Relaxed);
                                if let Some(previous) = peer.take() {
                                    let _ = previous.close().await;
                                }
                                let result = async {
                                    let offer: RTCSessionDescription = serde_json::from_str(&offer_json)
                                        .map_err(|error| format!("Invalid WebRTC offer: {error}"))?;
                                    let (gather_sender, mut gather_receiver) = channel::<()>(1);
                                    let handler = Arc::new(HostHandler {
                                        runtime: runtime.clone(),
                                        gather_complete: gather_sender,
                                        frame_receiver: frame_receiver.clone(),
                                        channel_open: worker_open.clone(),
                                    });
                                    let configuration = RTCConfigurationBuilder::new()
                                        .with_ice_servers(ice_servers.clone())
                                        .build();
                                    let connection = PeerConnectionBuilder::new()
                                        .with_configuration(configuration)
                                        .with_handler(handler)
                                        .with_runtime(runtime.clone())
                                        .with_udp_addrs(vec!["0.0.0.0:0".to_owned()])
                                        .build()
                                        .await
                                        .map_err(|error| format!("Could not create WebRTC connection: {error}"))?;
                                    connection.set_remote_description(offer).await
                                        .map_err(|error| format!("Could not apply browser offer: {error}"))?;
                                    let answer = connection.create_answer(None).await
                                        .map_err(|error| format!("Could not create WebRTC answer: {error}"))?;
                                    connection.set_local_description(answer).await
                                        .map_err(|error| format!("Could not set WebRTC answer: {error}"))?;
                                    let _ = webrtc::runtime::timeout(&*runtime, Duration::from_secs(12), gather_receiver.recv()).await;
                                    let local = connection.local_description().await
                                        .ok_or_else(|| "WebRTC did not produce a local answer.".to_owned())?;
                                    let value = serde_json::to_value(local)
                                        .map_err(|error| format!("Could not serialize WebRTC answer: {error}"))?;
                                    Ok::<_, String>((Arc::new(connection) as Arc<dyn PeerConnection>, value))
                                }.await;

                                match result {
                                    Ok((connection, answer)) => {
                                        peer = Some(connection);
                                        let _ = signal_sender.send(serde_json::json!({ "type": "answer", "payload": answer }));
                                    }
                                    Err(error) => {
                                        let _ = signal_sender.send(serde_json::json!({ "type": "webrtc-error", "payload": { "message": error } }));
                                    }
                                }
                            }
                            Err(TryRecvError::Empty) => {}
                            Err(TryRecvError::Disconnected) => break,
                        }
                        runtime.sleep(Duration::from_millis(10)).await;
                    }
                    worker_open.store(false, Ordering::Relaxed);
                    if let Some(connection) = peer {
                        let _ = connection.close().await;
                    }
                }));
            })
            .map_err(|error| format!("Could not start WebRTC worker: {error}"))?;

        Ok(Self { offer_sender, signal_receiver, frame_sender, channel_open, stop })
    }

    pub fn submit_offer(&self, offer: &serde_json::Value) -> Result<(), String> {
        self.offer_sender.send(offer.to_string())
            .map_err(|_| "WebRTC worker is not available.".to_owned())
    }

    pub fn is_open(&self) -> bool {
        self.channel_open.load(Ordering::Relaxed)
    }

    pub fn close_peer(&self) {
        // Keep the signaling worker alive so a later browser session can negotiate again.
        self.channel_open.store(false, Ordering::Relaxed);
    }

    pub fn try_send_frame(&self, frame: &[u8]) -> bool {
        if !self.is_open() || frame.len() > 4 * 1024 * 1024 {
            return false;
        }
        let _ = self.frame_sender.try_send(BytesMut::from(frame));
        true
    }

    pub fn try_recv_signal(&self) -> Option<serde_json::Value> {
        self.signal_receiver.try_recv().ok()
    }
}

impl Drop for WebRtcBridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.channel_open.store(false, Ordering::Relaxed);
    }
}
