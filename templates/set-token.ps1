# Write a project's Discord bot token to ~/.agy-bots/<project>/state/.env
# without echoing it or keeping it in shell history (run from the project folder):
#   .\.bot\runtime\set-token.ps1
# Written as UTF-8 without BOM and without trailing CRLF.
$root = $PSScriptRoot
while ($root -and -not (Test-Path (Join-Path $root '.bot\discord\project.json'))) { $root = Split-Path $root -Parent }
if (-not $root) { throw "no .bot\discord\project.json above $PSScriptRoot" }
$dir = Join-Path $HOME ".agy-bots\$(Split-Path $root -Leaf)\state"
New-Item -ItemType Directory -Force $dir | Out-Null
$s = Read-Host 'Discord bot token' -AsSecureString
$t = [Net.NetworkCredential]::new('', $s).Password.Trim()
if ($t -notmatch '^[A-Za-z0-9._-]{50,}$') { Write-Host 'This does not look like a bot token; nothing written.'; exit 1 }
[IO.File]::WriteAllText((Join-Path $dir '.env'), "DISCORD_BOT_TOKEN=$t")
Remove-Variable s, t
$ctlRel = [IO.Path]::GetRelativePath($root, (Join-Path $PSScriptRoot 'ctl.ps1'))
Write-Host "Written to $(Join-Path $dir '.env'). Restart the Discord bot if it is running: .\$ctlRel restart"
