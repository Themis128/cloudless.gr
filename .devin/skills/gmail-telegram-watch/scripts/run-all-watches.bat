@echo off
REM run-all-watches.py writes watches.log itself; do not redirect stdout here.
REM cmd redirection holds the log open in a way that blocks Python's append open.
"C:\Program Files\Python312\pythonw.exe" "C:\Users\tbaltzakis\AppData\Roaming\devin\skills\gmail-telegram-watch\scripts\run-all-watches.py"
