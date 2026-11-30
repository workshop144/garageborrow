# SAM `BuildMethod: makefile` target for SharpLayer in infra/template.yaml.
# Copies what scripts/build-sharp-layer.mjs built from pnpm-lock.yaml; like
# apps/api/Makefile it resolves and installs nothing itself (S4-3).

.PHONY: build-SharpLayer

build-SharpLayer:
	@test -n "$(ARTIFACTS_DIR)" || { echo "ARTIFACTS_DIR is not set (run via sam build)" >&2; exit 1; }
	@test -d build/nodejs/node_modules/sharp || { echo "sharp layer is missing: run node scripts/build-sharp-layer.mjs before sam build" >&2; exit 1; }
	mkdir -p "$(ARTIFACTS_DIR)"
	cp -R build/nodejs "$(ARTIFACTS_DIR)/"
