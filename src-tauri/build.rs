fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=../scripts/prepare-runtime.ps1");
        println!("cargo:rerun-if-changed=target/ort-x64/onnxruntime.dll");
        let status = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-File",
                "../scripts/prepare-runtime.ps1",
            ])
            .status()
            .expect("Windows PowerShell is required to prepare ONNX Runtime");
        assert!(status.success(), "ONNX Runtime preparation failed");
    }
    tauri_build::build()
}
