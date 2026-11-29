# PipeWire binding generator compatibility

These are the published MIT-licensed `libspa-sys` and `pipewire-sys` 0.8.0
sources from pipewire-rs (revision `449bf53f5d5edc8d0be6c0c80bc19d882f712dd7`).
The only change to each crate is its bindgen build dependency, from 0.69 to
0.72.1. Clang 22 with bindgen 0.69 can emit an opaque `spa_pod_builder`
instead of a struct with the fields required by `libspa` 0.8.

The patches keep the PipeWire capture APIs and runtime library unchanged.
Remove them when upgrading xcap to a release that no longer needs the
PipeWire 0.8 binding crates.
