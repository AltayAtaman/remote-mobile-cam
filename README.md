# Local WebRTC iPhone-to-OBS Webcam

Zero-cloud, zero-watermark local-network WebRTC webcam that turns an iPhone (iOS Safari) into a clean PC webcam feed for OBS Studio Virtual Camera on Windows 10/11.

## 1. Install Dependencies

```powershell
npm install
```

## 2. Generate Local HTTPS Certificates (`mkcert`)

iOS Safari requires HTTPS for `getUserMedia()` on LAN addresses.

1. Install `mkcert` (if not installed):
   ```powershell
   winget install FiloSottile.mkcert
   ```
2. Run the helper script to detect your LAN IPs and generate `./certs/cert.pem` and `./certs/key.pem`:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\setup-certs.ps1
   ```
3. Copy `rootCA.pem` (printed by the script) to your iPhone (via AirDrop, iCloud Drive, or email), install the profile in **Settings > General > VPN & Device Management**, then enable full trust in:
   **Settings > General > About > Certificate Trust Settings**

## 3. Windows Firewall Rule

Allow inbound HTTPS on port `3443` for Private networks (run in an elevated PowerShell):

```powershell
New-NetFirewallRule -DisplayName "iPhone Webcam HTTPS (3443)" -Direction Inbound -Protocol TCP -LocalPort 3443 -Action Allow -Profile Private
```

## 4. Start the Server & Connect iPhone

```powershell
npm start
```

- Open the PC dashboard: `http://127.0.0.1:3000/`
- Select your active network interface (5 GHz Wi-Fi or iOS USB Personal Hotspot `172.20.10.x`).
- Scan the QR code with your iPhone Camera and open it in **Safari**.
- Tap **Start Stream**.

> **Keeping Safari Active:** Use the **Dim Screen** button on `/cam` to turn the OLED screen black while keeping Safari awake via Screen Wake Lock. If iOS Auto-Lock still dims/locks after a few minutes, temporarily set **Settings > Display & Brightness > Auto-Lock** to **Never** during long calls.

## 5. Add to OBS Studio

1. In OBS Studio, add a **Browser** source:
   - **URL:** `http://127.0.0.1:3000/view`
   - **Width:** `1920`
   - **Height:** `1080`
2. Click **Start Virtual Camera** in OBS Studio, then select **OBS Virtual Camera** in Zoom, Teams, Meet, or Discord.
3. Optional query overrides for `/view`: `?fit=contain|cover`, `?mirror=0|1`, `?rotate=0|90|180|270`.

## Optional `.env`

Create `.env` in the project root to persist a fixed session token or ports:

```env
CAM_TOKEN=your-custom-token
HTTP_PORT=3000
HTTPS_PORT=3443
```
