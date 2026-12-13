# Установка Server Manager как службы Windows (автозапуск при включении компьютера, перезапуск при сбое).
# Запускать в PowerShell ОТ ИМЕНИ АДМИНИСТРАТОРА, из папки программы:   powershell -ExecutionPolicy Bypass -File deploy\windows-service.ps1
# Используется WinSW (https://github.com/winsw/winsw) — небольшая программа-обёртка. Скачайте WinSW-x64.exe
# и положите в папку deploy\ рядом с этим файлом под именем server-manager-service.exe.
param([ValidateSet('install','uninstall','start','stop')][string]$Action = 'install')
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$exe = Join-Path $PSScriptRoot 'server-manager-service.exe'
if (-not (Test-Path $exe)) { Write-Host "Не найден $exe. Скачайте WinSW-x64.exe (github.com/winsw/winsw/releases) и сохраните под этим именем." -ForegroundColor Yellow; exit 1 }
$node = (Get-Command node -ErrorAction Stop).Source
$xml = @"
<service>
  <id>ServerManager</id>
  <name>Server Manager 2</name>
  <description>Панель управления серверами и приложениями</description>
  <executable>$node</executable>
  <arguments>src/server/main.ts</arguments>
  <workingdirectory>$root</workingdirectory>
  <env name="SM_SUPERVISED" value="1" />
  <startmode>Automatic</startmode>
  <onfailure action="restart" delay="3 sec" />
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>60 sec</stoptimeout>
  <log mode="roll-by-size"><sizeThreshold>5120</sizeThreshold><keepFiles>3</keepFiles></log>
</service>
"@
Set-Content -Path (Join-Path $PSScriptRoot 'server-manager-service.xml') -Value $xml -Encoding UTF8
& $exe $Action
if ($Action -eq 'install') { & $exe start; Write-Host 'Служба установлена и запущена. Панель открывается по адресу http://localhost:3001' -ForegroundColor Green }
