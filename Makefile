# voidmerge makefile

.PHONY: all test bump

# Larger default stack for spawned threads. The js execution threads set
# their own stack explicitly, but this also covers other threads (e.g. tokio
# blocking threads) that may run v8 code in debug builds.
export RUST_MIN_STACK ?= 33554432

all: test

test:
	npm ci
	cargo fmt -- --check
	cargo clippy --locked -- -D warnings
	cargo run --manifest-path ./rs/voidmerge/Cargo.toml
	(cd rs/vm-js && RUSTFLAGS="-D warnings" cargo test --locked)
	RUSTFLAGS="-D warnings" cargo test --locked --all-features
	RUSTFLAGS="-D warnings" cargo test --locked --all-features -- --ignored js_stress --nocapture
	(cd rs/voidmerge/ && cargo rdme --force)
	(cd rs/vm-js/ && cargo rdme --force)
	npm test

bump:
	@if [ "$(ver)x" = "x" ]; then \
		echo "USAGE: make bump ver=0.0.2"; \
		exit 1; \
	fi
	sed -i 's/^\(version = "\)[^"]*"/\1$(ver)"/g' ./Cargo.toml
	sed -i 's/^\(\s*"version": "\)[^"]*"/\1$(ver)"/g' ./ts/voidmerge-types/package.json
	sed -i 's/^\(\s*"version": "\)[^"]*"/\1$(ver)"/g' ./ts/voidmerge-client/package.json
	sed -i 's/^\(\s*"version": "\)[^"]*"/\1$(ver)"/g' ./ts/voidmerge-code/package.json
	sed -i 's/^\(\s*"version": "\)[^"]*"/\1$(ver)"/g' ./ts/voidmerge-cli/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-types": "\)[^"]*"/\1^$(ver)"/g' ./ts/voidmerge-client/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-client": "\)[^"]*"/\1^$(ver)"/g' ./ts/voidmerge-cli/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-types": "\)[^"]*"/\1^$(ver)"/g' ./ts/voidmerge-cli/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-types": "\)[^"]*"/\1^$(ver)"/g' ./ts/vm-cf/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-client": "\)[^"]*"/\1^$(ver)"/g' ./ts/doc/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-code": "\)[^"]*"/\1^$(ver)"/g' ./ts/doc/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-client": "\)[^"]*"/\1^$(ver)"/g' ./ts/test-integration/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-code": "\)[^"]*"/\1^$(ver)"/g' ./ts/test-integration/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-client": "\)[^"]*"/\1^$(ver)"/g' ./ts/demo/todo-leader/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-code": "\)[^"]*"/\1^$(ver)"/g' ./ts/demo/todo-leader/package.json
	sed -i 's/^\(\s*"@voidmerge\/voidmerge-code": "\)[^"]*"/\1^$(ver)"/g' ./ts/demo/counter/package.json
	npm install
	cargo update
	$(MAKE) test
