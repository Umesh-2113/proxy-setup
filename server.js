const express = require('express');
const { createServer } = require('http');
const WebSocket = require('ws');
const { Client } = require('ssh2');
const path = require('path');

const app = express();
const server = createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname)));

wss.on('connection', (ws) => {
  let ssh = null;
  let stream = null;

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      
      if (msg.type === 'connect') {
        const { ip, username, password, port = 22 } = msg;
        
        ssh = new Client();
        
        ssh.on('ready', () => {
          ssh.shell((err, s) => {
            if (err) {
              ws.send(JSON.stringify({ type: 'error', data: err.message }));
              return;
            }
            stream = s;
            stream.on('data', (d) => ws.send(JSON.stringify({ type: 'data', data: d.toString() })));
            stream.on('close', () => {
              ws.send(JSON.stringify({ type: 'close' }));
            });
            ws.send(JSON.stringify({ type: 'connected' }));
          });
        }).on('error', (err) => {
          ws.send(JSON.stringify({ type: 'error', data: err.message }));
        }).connect({
          host: ip,
          port: port,
          username: username,
          password: password,
          readyTimeout: 10000
        });
      } else if (msg.type === 'input' && stream) {
        stream.write(msg.data);
      } else if (msg.type === 'resize' && stream) {
        stream.setWindow(msg.rows, msg.cols);
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: 'error', data: e.message }));
    }
  });

  ws.on('close', () => {
    if (stream) stream.end();
    if (ssh) ssh.end();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  console.log('Open proxy-setup.html in browser');
});
