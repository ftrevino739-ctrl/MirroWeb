use rand::distr::Alphanumeric;
use rand::Rng;

fn generate_preview_code() -> String {
    rand::rng()
        .sample_iter(&Alphanumeric)
        .take(10)
        .map(char::from)
        .map(|character| character.to_ascii_uppercase())
        .collect()
}

fn main() {
    let code = generate_preview_code();

    println!("MirroWeb Host — companion bootstrap");
    println!("===================================");
    println!();
    println!("Preview code: {code}");
    println!();
    println!("This is a local development preview only.");
    println!("It is NOT registered with a signaling service and cannot pair with MirroWeb Web yet.");
    println!("Do not treat this value as an authorization credential.");
    println!();
    println!("Next step: register a short-lived, single-use code with the signaling service");
    println!("and require local approval before creating a remote session.");
}