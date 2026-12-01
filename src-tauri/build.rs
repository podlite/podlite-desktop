// Tauri leaves the bundle's copyright out of the config it puts into the app (tauri-utils writes it as None), so About
// on Windows and Linux showed none; the copyright is taken from the config here and handed to the code.
fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let text = std::fs::read_to_string("tauri.conf.json").expect("tauri.conf.json");
    let config: serde_json::Value = serde_json::from_str(&text).expect("tauri.conf.json is JSON");
    let copyright = config["bundle"]["copyright"].as_str().unwrap_or_default();
    println!("cargo:rustc-env=PODLITE_COPYRIGHT={copyright}");
    tauri_build::build()
}
