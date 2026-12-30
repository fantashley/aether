let
  nixpkgs = builtins.getFlake "nixpkgs";
  overlay = (builtins.getFlake "github:oxalica/rust-overlay").overlays.default;
  pkgs = import nixpkgs { system = "x86_64-linux"; overlays = [ overlay ]; };
in pkgs.mkShell {
  packages = [
    (pkgs.rust-bin.stable.latest.default.override { targets = [ "wasm32-unknown-unknown" ]; })
    pkgs.wasm-bindgen-cli pkgs.binaryen pkgs.pkg-config pkgs.openssl pkgs.sqlite pkgs.git pkgs.nodejs pkgs.curl pkgs.bc pkgs.matrix-synapse
  ];
  CC_wasm32_unknown_unknown = "${pkgs.llvmPackages.clang-unwrapped}/bin/clang";
  AR_wasm32_unknown_unknown = "${pkgs.llvmPackages.llvm}/bin/llvm-ar";
  CFLAGS_wasm32_unknown_unknown = "-isystem ${pkgs.llvmPackages.clang-unwrapped.lib}/lib/clang/${pkgs.lib.versions.major pkgs.llvmPackages.clang-unwrapped.version}/include";
}
