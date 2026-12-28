#!/bin/sh
# Installs morris and the playbook it works by, or brings both up to date:
#   curl -fsSL https://raw.githubusercontent.com/1mb-dev/morris/main/install.sh -o morris-install.sh && sh morris-install.sh
# morris goes in ~/.local/share/morris, with a link in ~/.local/bin. The playbook goes in
# ~/.local/share/morris-playbook, and its commands in ~/.agents/skills; one you have already is left
# alone. An update replaces both folders whole, and only folders that this script made.
set -eu

fail() {
	echo "morris: $1${after:+. $after}" >&2
	exit 1
}

# What to add to a failure, once part of the work is done.
after=

# fetch <repo> <folder>: the newest release, or the main branch while there is none. Sets tag.
fetch() {
	tags=$(GIT_TERMINAL_PROMPT=0 git ls-remote --tags --refs --sort=-v:refname "$1" </dev/null) || fail "$1 could not be reached"
	tag=$(echo "$tags" | sed -nE 's#^[0-9a-f]+[[:space:]]+refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+)$#\1#p' | head -n 1)
	# Git warns about a signed or annotated tag here, which means nothing to the reader.
	said=$(git clone -q --depth 1 ${tag:+--branch "$tag"} "$1" "$2" </dev/null 2>&1) || fail "$1 could not be fetched: $said"
}

# replace <new folder> <place>: the old copy goes only once the new one is in place.
replace() {
	place=$2
	old=$new/old-$(basename "$2")
	: >"$1/.by-install-sh"
	[ ! -e "$2" ] || mv "$2" "$old"
	mv "$1" "$2" || fail "$2 could not be put in place"
}

# Where the playbook is, or on failure what morris says is wrong with it.
find_playbook() {
	node --input-type=module -e '
		const { pathToFileURL } = await import("node:url");
		const { findPlaybook } = await import(pathToFileURL(process.argv[1]));
		try { console.log(findPlaybook().root); } catch (error) { console.log(error.message); process.exitCode = 1; }
	' "$share/lib/playbook.js" </dev/null
}

# In a function, so that a download that breaks off runs nothing.
main() {
	repo=${MORRIS_REPO:-https://github.com/1mb-dev/morris}
	playbook_repo=${PLAYBOOK_REPO:-https://github.com/vnykmshr/playbook}
	share=$HOME/.local/share/morris
	# Resolved, as git prints it below.
	playbook=$(cd "$HOME/.local/share" 2>/dev/null && pwd -P || echo "$HOME/.local/share")/morris-playbook
	link=$HOME/.local/bin/morris

	[ "$(uname)" = Darwin ] || fail "macOS only"
	for tool in git node npm; do
		command -v "$tool" >/dev/null || fail "$tool is missing. Install it: $([ "$tool" = git ] && echo xcode-select --install || echo brew install node)"
	done
	# macOS has a git that only asks for the developer tools.
	git --version >/dev/null 2>&1 || fail "git does not run. Install it: xcode-select --install"
	node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' </dev/null ||
		fail "Node $(node --version) is too old, 22.19 or later is needed: brew install node"
	if [ -e "$link" ] || [ -L "$link" ]; then
		[ "$(readlink "$link")" = "$share/bin/morris.js" ] || fail "$link is there already and is not this morris: move it away first"
	fi
	if [ -e "$share" ] || [ -L "$share" ]; then
		[ -f "$share/.by-install-sh" ] || fail "$share is there already and is not this script's morris: move it away first"
	fi
	if [ -e "$playbook" ] || [ -L "$playbook" ]; then
		[ -f "$playbook/.by-install-sh" ] || fail "$playbook is there already and is not this script's playbook: move it away first"
	fi

	mkdir -p "$HOME/.local/share" "$HOME/.local/bin"
	new=$(mktemp -d "$share.XXXXXX")
	place='' old=''
	trap '[ -e "$place" ] || [ ! -e "$old" ] || mv "$old" "$place"; rm -rf "$new"' EXIT
	trap 'exit 1' HUP INT TERM

	fetch "$repo" "$new/morris"
	# No package gets to run a script of its own here.
	(cd "$new/morris" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error </dev/null) || fail "npm could not fetch Pi, so nothing was changed"
	version=$(node "$new/morris/bin/morris.js" --version </dev/null) || fail "the new copy does not run, so nothing was changed"
	replace "$new/morris" "$share"
	ln -sfn "$share/bin/morris.js" "$link"
	echo "installed: $version${tag:+, release $tag}"

	after="morris is in place"
	found=$(find_playbook) && ready=1 || ready=
	case "$found" in
	"$playbook" | *"$playbook/"* | *"$playbook has "* | *"the playbook is not installed"*)
		after="morris is in place: run the script again for the playbook"
		fetch "$playbook_repo" "$new/playbook"
		replace "$new/playbook" "$playbook"
		said=$("$playbook/scripts/install.sh" --target agents </dev/null 2>&1) || fail "the playbook could not be installed: $said"
		echo "$said" | grep 'Skipped: /' || true
		found=$(find_playbook) || fail "$found"
		echo "installed: the playbook${tag:+, release $tag}, with its commands in $HOME/.agents/skills"
		;;
	*)
		[ "$ready" ] || fail "$found"
		echo "using the playbook in $found"
		;;
	esac

	case ":$PATH:" in
	*":$HOME/.local/bin:"*) ;;
	*) echo "$HOME/.local/bin is not on your PATH. Add it to your shell's setup: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
	esac
	echo "Next, in a project folder: morris check, which says what is still missing"
}

main "$@"
