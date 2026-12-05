import sys

import paramiko

cmd = sys.argv[1] if len(sys.argv) > 1 else "uname -a"
c = paramiko.SSHClient()
c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
c.connect("192.168.1.70", username="tbaltzakis", password="themis", timeout=10)
stdin, stdout, stderr = c.exec_command(cmd)
print(stdout.read().decode("utf8", "replace"))
err = stderr.read().decode("utf8", "replace")
if err.strip():
    print("STDERR:", err[:400], file=sys.stderr)
c.close()
