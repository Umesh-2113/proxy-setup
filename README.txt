=== Web SSH Terminal - Setup Instructions ===

1. Open Command Prompt or PowerShell in this folder:
   cd C:\Users\admin\Desktop\proxy-setup

2. Install dependencies:
   npm install

3. Start the server:
   node server.js

4. Open browser and go to:
   http://localhost:3000

5. Enter your Linux VPS: IP, Username, Password
6. Click "Connect to Linux"
7. Real terminal will open - type any command (ls, apt install squid, etc.)

Note: Your VPS must be reachable from your PC (port 22 open).
