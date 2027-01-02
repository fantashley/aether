{
  description = "Aether: a Matrix web client built around nicer appearance options";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

      packageJson = lib.importJSON ./package.json;

      # The static site: index.html plus hashed assets, ready for any static
      # file server.
      aetherFor =
        pkgs:
        pkgs.buildNpmPackage {
          pname = "aether";
          inherit (packageJson) version;

          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./package.json
              ./package-lock.json
              ./index.html
              ./tsconfig.json
              ./vite.config.ts
              ./elementCall.ts
              ./pdfFrame.ts
              ./public
              ./src
            ];
          };

          # Regenerate after any change to package-lock.json:
          #   nix run nixpkgs#prefetch-npm-deps -- package-lock.json
          npmDepsHash = "sha256-RXYtsTsMQz7ZGpqc5eU+L0jfnl4N6INweROl0JLjzj0=";
          nodejs = pkgs.nodejs_26;

          # Shown next to the version, in the profile drawer.
          AETHER_BUILD = self.shortRev or "";

          # `npm run build` typechecks and bundles; the tests run as the check phase.
          doCheck = true;
          checkPhase = ''
            runHook preCheck
            npm test
            runHook postCheck
          '';

          installPhase = ''
            runHook preInstall
            cp -r dist $out
            runHook postInstall
          '';

          meta = {
            description = "Matrix web client (static site)";
            homepage = "https://github.com/fantashley/aether";
            platforms = lib.platforms.all;
          };
        };
    in
    {
      packages = forAllSystems (pkgs: rec {
        aether = aetherFor pkgs;
        default = aether;
      });

      overlays.default = final: _prev: { aether = aetherFor final; };

      checks = forAllSystems (pkgs: {
        # Build, typecheck and test.
        aether = self.packages.${pkgs.stdenv.hostPlatform.system}.aether;
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell { packages = [ pkgs.nodejs_26 ]; };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt-rfc-style);
    };
}
