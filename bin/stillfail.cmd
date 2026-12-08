@echo off
setlocal
rem still.fail's command on Windows (Unix's is bin/stillfail): the release's station\stillfail-cli.exe (pion/cli;
rem STILLFAIL_CLI names another, a clone's), told which release this is. update, replace and screen-service's install and
rem uninstall are stillfail.ps1's, beside this, and so is uninstall, which removes this file with its release: cmd reads
rem a batch file a line at a time as it runs it, so that runs from a copy of this file in the temporary folder, which cmd
rem reads on instead (the release named by STILLFAIL_CMD_HOME).
if /i "%~1"=="uninstall" goto uninstall
if /i "%~1"=="update" goto script
if /i "%~1"=="replace" goto script
if /i "%~1"=="screen-service" goto screen
:cli
set "STILLFAIL_CLI_APP=%~dp0.."
if defined STILLFAIL_CLI if exist "%STILLFAIL_CLI%" goto given
if not exist "%~dp0..\station\stillfail-cli.exe" goto missing
"%~dp0..\station\stillfail-cli.exe" %*
exit /b %ERRORLEVEL%
:given
"%STILLFAIL_CLI%" %*
exit /b %ERRORLEVEL%
:missing
echo stillfail: no "%~dp0..\station\stillfail-cli.exe"; reinstall still.fail (in a clone, name one built by STILLFAIL_CLI)>&2
exit /b 1
:screen
if /i "%~2"=="install" goto script
if /i "%~2"=="uninstall" goto script
goto cli
:uninstall
if defined STILLFAIL_CMD_HOME goto script
set "STILLFAIL_CMD_HOME=%~dp0"
set "STILLFAIL_CMD_COPY=%TEMP%\stillfail-uninstall-%RANDOM%.cmd"
copy /y "%~f0" "%STILLFAIL_CMD_COPY%" >nul || goto script
"%STILLFAIL_CMD_COPY%" %*
:script
if not defined STILLFAIL_CMD_HOME set "STILLFAIL_CMD_HOME=%~dp0"
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%STILLFAIL_CMD_HOME%stillfail.ps1" %*
exit /b %ERRORLEVEL%
