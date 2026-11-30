# apps/desktop

The Tauri 2 shell around the same React code (FLINK_API.md). `src-tauri/` holds the Rust side: the one command
`flink_request` (direct and HTTP proxy; none, basic, bearer, token command, mTLS and custom headers; secrets from
the OS keychain), the keychain, saved connections and Save as….

- Run: `pnpm --filter @sl/desktop tauri dev` (needs Rust: `rustup`).
- Rust tests: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.
- Not built yet: SSH and Kubernetes tunnels and certificate trust (CONN-06/12, v1), installers (INST-01).
