#!/bin/bash
# ACR Route Planner - Mac launcher. Double-click to start.
cd "$(dirname "$0")" || exit 1
# Node's installer and Homebrew put node here; make sure we can see it.
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"

fail() {
  echo
  echo "  $1"
  echo
  read -r -p "Press Return to close this window. "
  exit 1
}

if ! command -v node >/dev/null 2>&1; then
  open "https://nodejs.org/en/download"
  fail "Node.js is not installed. The planner needs it to run. Install the \"LTS\" version from the page that just opened, then double-click Start Planner again."
fi

major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 18 ]; then
  open "https://nodejs.org/en/download"
  fail "Your Node.js is too old (version $major). The planner needs 18 or newer. Install the current \"LTS\" version, then try again."
fi

if [ ! -d node_modules/express ]; then
  echo "First run: installing what the planner needs. This takes a minute..."
  npm install --no-audit --no-fund || fail "The install failed. Check your internet connection and try again."
fi

ACR_OPEN_BROWSER=1 node server.js
echo
read -r -p "The planner has stopped. Press Return to close this window. "
