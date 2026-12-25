# MirroWeb Host (Rust)

This crate is the starting point for the optional native companion.

## Current state

- Generates a random development preview code using the operating system's random source through Rust's rand crate.
- Does not open a network listener.
- Does not register a code with a server.
- Does not launch applications, capture the screen, inject input or expose files.

The preview code is deliberately not accepted by the web UI. Pairing will only be enabled after the one-time-code exchange, local approval screen, authenticated signaling and session revocation are implemented.

## Run

From this folder, run: cargo run

## Planned capabilities

Capabilities must be separate and opt-in: screen.view, app.launch for approved app IDs, input.control, clipboard.read, clipboard.write and files.transfer. Arbitrary shell execution is not a default capability.