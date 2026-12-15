@echo off
cd /d "%~dp0"
start "" npm --workspace @harness/desktop run start
