#!/bin/sh
# Installs morris, or brings him up to date:
#   curl -fsSL https://raw.githubusercontent.com/1mb-dev/morris/main/install.sh | sh
# He goes in ~/.local/share/morris, with a link to him in ~/.local/bin. Nothing else is changed.
set -eu

fail() {
	echo "morris: $1" >&2
	exit 1
}

# In a function, so that a download that breaks off runs nothing.
main() {
	repo=${MORRIS_REPO:-https://github.com/1mb-dev/morris}
	share=$HOME/.local/share/morris
	link=$HOME/.local/bin/morris

	[ "$(uname)" = Darwin ] || fail "macOS only for now"
	for tool in git node npm; do
		command -v "$tool" >/dev/null || fail "$tool is missing. Install it: $([ "$tool" = git ] && echo xcode-select --install || echo brew install node)"
	done
	node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' </dev/null ||
		fail "Node $(node --version) is too old, 22.19 or later is needed: brew install node"
	if [ -e "$link" ] || [ -L "$link" ]; then
		[ "$(readlink "$link")" = "$share/bin/morris.js" ] || fail "$link is there already and is not this morris: move it away first"
	fi
	if [ -e "$share" ] || [ -L "$share" ]; then
		grep -q '"name": "morris"' "$share/package.json" 2>/dev/null || fail "$share is there already and is not morris: move it away first"
	fi

	# The newest release, or the main branch while there is none.
	tags=$(GIT_TERMINAL_PROMPT=0 git ls-remote --tags --refs --sort=-v:refname "$repo" </dev/null) || fail "$repo could not be reached"
	tag=$(echo "$tags" | sed -nE 's#.*refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+)$#\1#p' | head -n 1)

	mkdir -p "$HOME/.local/share" "$HOME/.local/bin"
	new=$(mktemp -d "$share.XXXXXX")
	trap 'rm -rf "$new"' EXIT
	trap 'exit 1' HUP INT TERM
	git -c advice.detachedHead=false clone -q --depth 1 ${tag:+--branch "$tag"} "$repo" "$new/morris" </dev/null
	# No package gets to run a script of its own here.
	(cd "$new/morris" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error </dev/null)
	version=$(node "$new/morris/bin/morris.js" --version </dev/null) || fail "the new copy does not run, so nothing was changed"

	# The old copy goes only once the new one is in place.
	[ ! -e "$share" ] || mv "$share" "$new/old"
	mv "$new/morris" "$share" || {
		[ ! -e "$new/old" ] || mv "$new/old" "$share"
		fail "$share could not be put in place"
	}
	ln -sfn "$share/bin/morris.js" "$link"

	echo "installed: $version${tag:+, release $tag}"
	case ":$PATH:" in
	*":$HOME/.local/bin:"*) ;;
	*) echo "$HOME/.local/bin is not on your PATH. Add it to your shell's setup: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
	esac
	echo "Next, in a project folder: morris check, which says what is still missing"
}

main "$@"
