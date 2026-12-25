#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use eframe::egui;

struct MirroWebHost;

impl eframe::App for MirroWebHost {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(egui::Color32::from_rgb(250, 250, 250)).inner_margin(egui::Margin::same(28)))
            .show(ctx, |ui| {
                ui.set_max_width(440.0);
                ui.add_space(12.0);
                ui.heading("MirroWeb Host");
                ui.add_space(24.0);
                ui.label("Host status");
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    ui.colored_label(egui::Color32::from_rgb(170, 115, 45), "●");
                    ui.label("Pairing service not configured");
                });
                ui.add_space(18.0);
                ui.separator();
                ui.add_space(12.0);
                ui.label("This computer is not accepting remote sessions.");
                ui.label("A passcode will appear here when the secure pairing service is connected.");
                ui.add_space(20.0);
                ui.label("No screen, input or files are shared in this build.");
            });
    }
}

fn main() -> eframe::Result<()> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("MirroWeb Host")
            .with_inner_size([520.0, 300.0])
            .with_min_inner_size([420.0, 260.0]),
        ..Default::default()
    };
    eframe::run_native(
        "MirroWeb Host",
        options,
        Box::new(|_creation_context| Ok(Box::new(MirroWebHost))),
    )
}
