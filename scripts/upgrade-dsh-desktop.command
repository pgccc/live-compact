#!/bin/zsh
# Install the local build after Desktop exits. Do not restart it or touch its sessions.
set -eu
umask 077
package=dsh-live-compact-pro
version=$(/usr/bin/plutil -extract version raw -o - "${0:A:h:h}/packages/$package/package.json")
cli="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
root=${DSH_HOME:-$HOME/.dsh}
profile="$root/profiles/desktop"
archive="${0:A:h:h}/.build/dsh/$package-$version.tgz"
if [[ ! -x "$cli" || ! -f "$profile/package.json" || ! -f "$archive" ]]; then
  echo "找不到桌面版、已初始化的配置或安装包。请确认已在仓库中运行 npm run pack:dsh。"
  exit 1
fi
if [[ "${root:A}" == "${HOME:A}/.dsh" ]] && /usr/bin/pgrep -x 'DeepSeek Harness' >/dev/null; then
  echo "DeepSeek Harness 仍在运行。请等任务完成，完全退出后再打开本文件。"
  exit 1
fi
backup=$(mktemp -d "$root/live-compact-upgrade.XXXXXX")
for item in package.json pnpm-lock.yaml pnpm-workspace.yaml cordis.patch.yml; do
  if [[ -f "$profile/$item" ]]; then cp "$profile/$item" "$backup/"; fi
done
echo "原配置备份在 $backup"
# pnpm keeps a file: reference. Keep that file independent of the build directory.
cp "$archive" "$backup/$package-$version.tgz"
"$cli" plugin --profile desktop add --registry https://registry.npmjs.org/ --ignore-scripts "$backup/$package-$version.tgz"
for entry in package.json dist/index.js dist/client.js; do
  tar -xOf "$archive" "package/$entry" | cmp - "$profile/node_modules/$package/$entry"
done
echo "Live Compact Pro $version 已安装并校验。请重新打开 DeepSeek Harness。"
