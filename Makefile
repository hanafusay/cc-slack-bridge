.PHONY: setup-launchd install-launchd uninstall-launchd help

help:
	@echo "Available commands:"
	@echo "  make setup-launchd       - Generate listener/keeper plist files"
	@echo "  make install-launchd     - Install launchd jobs (run after setup-launchd)"
	@echo "  make uninstall-launchd   - Uninstall all launchd jobs"

setup-launchd:
	@echo "Generating plist files..."
	@node deploy/mac/generate-launchd.mjs

install-launchd:
	@cd deploy/mac/launchd && ./install.sh

uninstall-launchd:
	@cd deploy/mac/launchd && ./install.sh --uninstall
