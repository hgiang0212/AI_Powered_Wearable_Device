/*
 * ============================================================================
 * AIris Firmware — ESP32-S3 CAM / ESP32-CAM (OV2640 / OV3660 / OV5640 + PSRAM)
 * Compatible with AI_Powered_Wearable_Device (AIris-System)
 * ============================================================================
 * Hardware: ESP32-S3-WROOM N16R8 CAM (DEFAULT) / XIAO ESP32S3 / AI-Thinker
 *           (Thin-Edge: Video ONLY — Audio handled via Bluetooth E13 / PC)
 *
 * Arduino IDE Board Settings (ESP32-S3-WROOM N16R8 CAM):
 *   - Board            : "ESP32S3 Dev Module"
 *   - USB CDC On Boot  : "Enabled"
 *   - Flash Size       : "16MB (128Mb)"
 *   - Partition Scheme : "Huge APP (3MB No OTA/1MB SPIFFS)"
 *   - PSRAM            : "OPI PSRAM"
 *
 * Endpoints (100% compatible with AIris-System/backend/services/camera_service.py):
 *   - Port 80 (STA): http://<ESP32_IP>:80/stream          (HTTP MJPEG stream)
 *   - Port 80 (AP) : http://192.168.4.1/set-wifi?ssid=...&pass=... (WiFi Setup)
 *   - Port 81 (STA): http://<ESP32_IP>:81/status          (JSON health & RSSI)
 *   - Port 81 (STA): http://<ESP32_IP>:81/control?res=qvga|vga
 *                    http://<ESP32_IP>:81/control?var=vflip&val=1
 * ============================================================================
 */

#include "esp_camera.h"
#include "esp_http_server.h"
#include "esp_timer.h"
#include <Preferences.h>
#include <WiFi.h>

// ============================================================================
// 1. WI-FI CONFIGURATION
// ============================================================================
// Default Wi-Fi fallback (used if no Wi-Fi has been saved via Setup WiFi UI).
// Leave empty "" to boot directly into "ESP32-CAM-SETUP" AP mode for UI setup.
const char *DEFAULT_WIFI_SSID = "CuManhGiau";
const char *DEFAULT_WIFI_PASSWORD = "0915088928";

const char *SETUP_AP_SSID = "ESP32-CAM-SETUP";

// Optional: uncomment to assign a static IP in STA mode
// #define USE_STATIC_IP
#ifdef USE_STATIC_IP
IPAddress LOCAL_IP(192, 168, 1, 100);
IPAddress GATEWAY(192, 168, 1, 1);
IPAddress SUBNET(255, 255, 255, 0);
#endif

// ============================================================================
// 2. CAMERA BOARD PINOUT SELECTION
// ============================================================================
// Uncomment EXACTLY ONE board below:
#define CAMERA_MODEL_ESP32S3_EYE         // ESP32-S3-WROOM N16R8 CAM / Freenove / ESP32-S3-EYE (DEFAULT)
// #define CAMERA_MODEL_XIAO_ESP32S3     // Seeed Studio XIAO ESP32S3 Sense
// #define CAMERA_MODEL_AI_THINKER       // Classic ESP32-CAM (AI-Thinker)

#if defined(CAMERA_MODEL_AI_THINKER)
  #define PWDN_GPIO_NUM  32
  #define RESET_GPIO_NUM -1
  #define XCLK_GPIO_NUM   0
  #define SIOD_GPIO_NUM  26
  #define SIOC_GPIO_NUM  27

  #define Y9_GPIO_NUM    35
  #define Y8_GPIO_NUM    34
  #define Y7_GPIO_NUM    39
  #define Y6_GPIO_NUM    36
  #define Y5_GPIO_NUM    21
  #define Y4_GPIO_NUM    19
  #define Y3_GPIO_NUM    18
  #define Y2_GPIO_NUM     5
  #define VSYNC_GPIO_NUM 25
  #define HREF_GPIO_NUM  23
  #define PCLK_GPIO_NUM  22
#elif defined(CAMERA_MODEL_ESP32S3_EYE)
  #define PWDN_GPIO_NUM  -1
  #define RESET_GPIO_NUM -1
  #define XCLK_GPIO_NUM  15
  #define SIOD_GPIO_NUM   4
  #define SIOC_GPIO_NUM   5

  #define Y9_GPIO_NUM    16
  #define Y8_GPIO_NUM    17
  #define Y7_GPIO_NUM    18
  #define Y6_GPIO_NUM    12
  #define Y5_GPIO_NUM    10
  #define Y4_GPIO_NUM     8
  #define Y3_GPIO_NUM     9
  #define Y2_GPIO_NUM    11
  #define VSYNC_GPIO_NUM  6
  #define HREF_GPIO_NUM   7
  #define PCLK_GPIO_NUM  13
#elif defined(CAMERA_MODEL_XIAO_ESP32S3)
  #define PWDN_GPIO_NUM  -1
  #define RESET_GPIO_NUM -1
  #define XCLK_GPIO_NUM  10
  #define SIOD_GPIO_NUM  40
  #define SIOC_GPIO_NUM  39

  #define Y9_GPIO_NUM    48
  #define Y8_GPIO_NUM    11
  #define Y7_GPIO_NUM    12
  #define Y6_GPIO_NUM    14
  #define Y5_GPIO_NUM    16
  #define Y4_GPIO_NUM    18
  #define Y3_GPIO_NUM    17
  #define Y2_GPIO_NUM    15
  #define VSYNC_GPIO_NUM 38
  #define HREF_GPIO_NUM  47
  #define PCLK_GPIO_NUM  13
#endif

// ============================================================================
// 3. MJPEG STREAMING CONSTANTS & RUNTIME STATE
// ============================================================================
#define PART_BOUNDARY "123456789000000000000987654321"
static const char *STREAM_CONTENT_TYPE =
    "multipart/x-mixed-replace;boundary=" PART_BOUNDARY;
static const char *STREAM_BOUNDARY = "\r\n--" PART_BOUNDARY "\r\n";
static const char *STREAM_PART =
    "Content-Type: image/jpeg\r\nContent-Length: %u\r\nX-Timestamp: %lld\r\n\r\n";

static httpd_handle_t stream_httpd = NULL;   // Port 80 (/stream + /set-wifi)
static httpd_handle_t control_httpd = NULL;  // Port 81 (/control + /status)
static Preferences prefs;

static String active_ssid = "";
static String active_pass = "";
static bool ap_setup_mode = false;
static bool pending_restart = false;
static unsigned long restart_at_ms = 0;

static unsigned long last_wifi_check_ms = 0;
static const unsigned long WIFI_CHECK_INTERVAL_MS = 3000;

// ============================================================================
// 4. HELPERS
// ============================================================================
static String urlDecode(const char *src) {
  String out;
  out.reserve(strlen(src));
  while (*src) {
    if (*src == '+') {
      out += ' ';
      src++;
    } else if (*src == '%' && isxdigit((unsigned char)src[1]) &&
               isxdigit((unsigned char)src[2])) {
      char hex[3] = {src[1], src[2], '\0'};
      out += (char)strtol(hex, NULL, 16);
      src += 3;
    } else {
      out += *src++;
    }
  }
  return out;
}

static const char *getSensorName(sensor_t *s) {
  if (!s) return "NONE";
  if (s->id.PID == OV5640_PID) return "OV5640";
  if (s->id.PID == OV3660_PID) return "OV3660";
  if (s->id.PID == OV2640_PID) return "OV2640";
  return "OTHER";
}

// ============================================================================
// 5. HTTP HANDLERS
// ============================================================================

/**
 * Port 80: GET /stream
 * Continuously streams JPEG frames with minimal latency (CAMERA_GRAB_LATEST).
 * Matches AIris-System/backend/services/camera_service.py: http://<ip>:80/stream
 */
static esp_err_t stream_handler(httpd_req_t *req) {
  camera_fb_t *fb = NULL;
  esp_err_t res = ESP_OK;
  char part_buf[128];

  res = httpd_resp_set_type(req, STREAM_CONTENT_TYPE);
  if (res != ESP_OK) {
    return res;
  }

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  httpd_resp_set_hdr(req, "Cache-Control", "no-cache, no-store, must-revalidate");

  // Cap MJPEG stream: 25 FPS (40ms) for cool OV2640, 18 FPS (55ms) for warmer OV5640/OV3660
  sensor_t *s = esp_camera_sensor_get();
  const int64_t min_frame_us = (s && s->id.PID == OV2640_PID) ? 40000 : 55000;

  while (true) {
    int64_t frame_start_us = esp_timer_get_time();
    fb = esp_camera_fb_get();
    if (!fb) {
      Serial.println("[STREAM] Camera capture failed");
      res = ESP_FAIL;
      break;
    }

    int64_t ts_us = esp_timer_get_time();
    size_t hlen = snprintf(
        part_buf, sizeof(part_buf), STREAM_PART, (unsigned int)fb->len, ts_us);

    res = httpd_resp_send_chunk(req, STREAM_BOUNDARY, strlen(STREAM_BOUNDARY));
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, part_buf, hlen);
    }
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, (const char *)fb->buf, fb->len);
    }

    esp_camera_fb_return(fb);
    fb = NULL;

    if (res != ESP_OK) {
      Serial.println("[STREAM] Client disconnected");
      break;
    }

    int64_t elapsed_us = esp_timer_get_time() - frame_start_us;
    if (elapsed_us < min_frame_us) {
      vTaskDelay(pdMS_TO_TICKS((min_frame_us - elapsed_us) / 1000));
    }
  }

  return res;
}

/**
 * Port 80: GET /set-wifi?ssid=...&pass=...
 * Matches AIris-System/backend/api/routes.py (provision_esp32_wifi).
 * Saves Wi-Fi credentials to NVS Preferences and schedules a clean reboot.
 */
static esp_err_t set_wifi_handler(httpd_req_t *req) {
  char query[256] = {0};
  char raw_ssid[96] = {0};
  char raw_pass[96] = {0};

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");

  if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK ||
      httpd_query_key_value(query, "ssid", raw_ssid, sizeof(raw_ssid)) != ESP_OK) {
    httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Missing ssid parameter");
    return ESP_FAIL;
  }

  httpd_query_key_value(query, "pass", raw_pass, sizeof(raw_pass));

  String new_ssid = urlDecode(raw_ssid);
  String new_pass = urlDecode(raw_pass);
  new_ssid.trim();

  if (new_ssid.length() == 0) {
    httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "SSID cannot be empty");
    return ESP_FAIL;
  }

  prefs.begin("airis_wifi", false);
  prefs.putString("ssid", new_ssid);
  prefs.putString("pass", new_pass);
  prefs.end();

  Serial.printf("[WIFI] Saved new credentials for SSID: %s. Restarting...\n",
                new_ssid.c_str());

  httpd_resp_set_type(req, "application/json");
  const char *ok_json = "{\"ok\":true,\"message\":\"Credentials saved. Restarting...\"}";
  esp_err_t res = httpd_resp_send(req, ok_json, strlen(ok_json));

  pending_restart = true;
  restart_at_ms = millis() + 800;
  return res;
}

/**
 * Port 81: GET /control
 * Supports:
 *   - /control?res=qvga   -> 320x240
 *   - /control?res=vga    -> 640x480
 *   - /control?var=quality&val=<10..63>
 *   - /control?var=hmirror&val=<0|1>
 *   - /control?var=vflip&val=<0|1>
 */
static esp_err_t control_handler(httpd_req_t *req) {
  char query[128] = {0};
  char param_res[16] = {0};
  char param_var[32] = {0};
  char param_val[16] = {0};

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");

  if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK) {
    httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Missing query parameters");
    return ESP_FAIL;
  }

  sensor_t *s = esp_camera_sensor_get();
  if (!s) {
    httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Camera sensor unavailable");
    return ESP_FAIL;
  }

  int status = 0;

  if (httpd_query_key_value(query, "res", param_res, sizeof(param_res)) == ESP_OK) {
    if (strcmp(param_res, "qvga") == 0) {
      status = s->set_framesize(s, FRAMESIZE_QVGA);
      Serial.println("[CONTROL] Resolution -> QVGA (320x240)");
    } else if (strcmp(param_res, "vga") == 0) {
      status = s->set_framesize(s, FRAMESIZE_VGA);
      Serial.println("[CONTROL] Resolution -> VGA (640x480)");
    } else {
      httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Unsupported res (use qvga or vga)");
      return ESP_FAIL;
    }
  } else if (httpd_query_key_value(query, "var", param_var, sizeof(param_var)) == ESP_OK &&
             httpd_query_key_value(query, "val", param_val, sizeof(param_val)) == ESP_OK) {
    int val = atoi(param_val);
    if (strcmp(param_var, "framesize") == 0) {
      status = s->set_framesize(s, (framesize_t)val);
    } else if (strcmp(param_var, "quality") == 0) {
      status = s->set_quality(s, constrain(val, 10, 63));
    } else if (strcmp(param_var, "hmirror") == 0) {
      status = s->set_hmirror(s, val ? 1 : 0);
    } else if (strcmp(param_var, "vflip") == 0) {
      status = s->set_vflip(s, val ? 1 : 0);
    } else if (strcmp(param_var, "brightness") == 0) {
      status = s->set_brightness(s, constrain(val, -2, 2));
    } else if (strcmp(param_var, "saturation") == 0) {
      status = s->set_saturation(s, constrain(val, -2, 2));
    } else {
      httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Unknown var parameter");
      return ESP_FAIL;
    }
  } else {
    httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Expected ?res=... or ?var=...&val=...");
    return ESP_FAIL;
  }

  if (status != 0) {
    httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Sensor update failed");
    return ESP_FAIL;
  }

  httpd_resp_set_type(req, "application/json");
  const char *ok_json = "{\"ok\":true}";
  return httpd_resp_send(req, ok_json, strlen(ok_json));
}

/**
 * Port 81: GET /status
 * Returns camera sensor state, Wi-Fi RSSI, and free PSRAM.
 */
static esp_err_t status_handler(httpd_req_t *req) {
  sensor_t *s = esp_camera_sensor_get();
  char json_buf[288];
  String ip_str = ap_setup_mode ? WiFi.softAPIP().toString() : WiFi.localIP().toString();
  snprintf(
      json_buf,
      sizeof(json_buf),
      "{\"ok\":true,\"mode\":\"%s\",\"sensor\":\"%s\",\"ip\":\"%s\",\"rssi\":%d,\"framesize\":%d,\"quality\":%d,\"free_psram\":%u}",
      ap_setup_mode ? "AP" : "STA",
      getSensorName(s),
      ip_str.c_str(),
      ap_setup_mode ? 0 : WiFi.RSSI(),
      s ? (int)s->status.framesize : -1,
      s ? (int)s->status.quality : -1,
      (unsigned int)ESP.getFreePsram());

  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  httpd_resp_set_type(req, "application/json");
  return httpd_resp_send(req, json_buf, strlen(json_buf));
}

// ============================================================================
// 6. SERVER & CAMERA INITIALIZATION
// ============================================================================
static void startCameraServers() {
  // Primary Server (Port 80: /stream for AIris backend + /set-wifi for AP setup)
  httpd_config_t stream_config = HTTPD_DEFAULT_CONFIG();
  stream_config.server_port = 80;
  stream_config.ctrl_port = 32768;
  stream_config.send_wait_timeout = 5;
  stream_config.recv_wait_timeout = 5;

  httpd_uri_t stream_uri = {
      .uri = "/stream", .method = HTTP_GET, .handler = stream_handler, .user_ctx = NULL};
  httpd_uri_t set_wifi_uri = {
      .uri = "/set-wifi", .method = HTTP_GET, .handler = set_wifi_handler, .user_ctx = NULL};

  if (httpd_start(&stream_httpd, &stream_config) == ESP_OK) {
    httpd_register_uri_handler(stream_httpd, &stream_uri);
    httpd_register_uri_handler(stream_httpd, &set_wifi_uri);
    Serial.println("[HTTP] Stream & Setup server started on port 80");
  } else {
    Serial.println("[HTTP] Failed to start port 80 server!");
  }

  // Control & Diagnostics Server (Port 81 — isolated so /status is never blocked by MJPEG)
  httpd_config_t ctrl_config = HTTPD_DEFAULT_CONFIG();
  ctrl_config.server_port = 81;
  ctrl_config.ctrl_port = 32769;

  httpd_uri_t control_uri = {
      .uri = "/control", .method = HTTP_GET, .handler = control_handler, .user_ctx = NULL};
  httpd_uri_t status_uri = {
      .uri = "/status", .method = HTTP_GET, .handler = status_handler, .user_ctx = NULL};

  if (httpd_start(&control_httpd, &ctrl_config) == ESP_OK) {
    httpd_register_uri_handler(control_httpd, &control_uri);
    httpd_register_uri_handler(control_httpd, &status_uri);
    Serial.println("[HTTP] Control & Status server started on port 81");
  } else {
    Serial.println("[HTTP] Failed to start port 81 server!");
  }
}

static bool initCamera() {
  camera_config_t config;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;

  config.xclk_freq_hz = 20000000;  // 16MHz reduces sensor heat & bus noise
  config.pixel_format = PIXFORMAT_JPEG;

  if (psramFound()) {
    config.frame_size = FRAMESIZE_VGA;       // 640x480 default
    config.jpeg_quality = 16;                // 12..15 sweet spot
    config.fb_count = 3;                     // Double buffering in PSRAM
    config.fb_location = CAMERA_FB_IN_PSRAM;
    config.grab_mode = CAMERA_GRAB_LATEST;   // Always drop stale frame on-chip
    Serial.printf("[CAM] PSRAM detected (%u bytes free). VGA + fb_count=2 + GRAB_LATEST.\n",
                  (unsigned int)ESP.getFreePsram());
  } else {
    config.frame_size = FRAMESIZE_QVGA;
    config.jpeg_quality = 15;
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_DRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
    Serial.println("[CAM] WARNING: PSRAM not found! Falling back to QVGA in DRAM.");
  }

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("[CAM] Init failed with error 0x%x\n", err);
    return false;
  }

  // Sensor-specific tuning (OV2640 / OV3660 / OV5640)
  sensor_t *s = esp_camera_sensor_get();
  if (s) {
    Serial.printf("[CAM] Detected sensor: %s (PID=0x%04x)\n", getSensorName(s), s->id.PID);
    s->set_gain_ctrl(s, 1);
    s->set_exposure_ctrl(s, 1);
    s->set_whitebal(s, 1);
    s->set_wb_mode(s, 0);
    s->set_aec2(s, 1);

    if (s->id.PID == OV3660_PID) {
      s->set_vflip(s, 1);
      s->set_brightness(s, 1);
      s->set_saturation(s, -2);
      s->set_awb_gain(s, 0);
      s->set_framesize(s, psramFound() ? FRAMESIZE_VGA : FRAMESIZE_QVGA);
      Serial.println("[CAM] Applied OV3660 tuning.");
    } else if (s->id.PID == OV5640_PID) {
      s->set_awb_gain(s, 0);
      s->set_aec2(s, 0);
      s->set_quality(s, 15);
      s->set_framesize(s, psramFound() ? FRAMESIZE_VGA : FRAMESIZE_QVGA);
      Serial.println("[CAM] Applied OV5640 tuning (aec2=0, quality=15).");
    } else {
      s->set_awb_gain(s, 1);
    }
  }

  // Discard first 3 frames so AWB/AEC settle before streaming
  for (int i = 0; i < 3; i++) {
    camera_fb_t *warm = esp_camera_fb_get();
    if (warm) esp_camera_fb_return(warm);
  }
  return true;
}

static void startSetupAP() {
  ap_setup_mode = true;
  WiFi.disconnect(true);
  WiFi.mode(WIFI_AP);
  WiFi.softAP(SETUP_AP_SSID);
  Serial.println("[WIFI] Started Setup AP mode!");
  Serial.printf("[WIFI] Connect PC to Wi-Fi: %s\n", SETUP_AP_SSID);
  Serial.printf("[WIFI] Provision URL      : http://%s/set-wifi?ssid=...&pass=...\n",
                WiFi.softAPIP().toString().c_str());
}

static void connectWiFi() {
  prefs.begin("airis_wifi", true);
  active_ssid = prefs.getString("ssid", "");
  active_pass = prefs.getString("pass", "");
  prefs.end();

  if (active_ssid.length() == 0) {
    active_ssid = DEFAULT_WIFI_SSID;
    active_pass = DEFAULT_WIFI_PASSWORD;
  }

  if (active_ssid.length() == 0) {
    startSetupAP();
    return;
  }

  ap_setup_mode = false;
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);  // Disable modem sleep for lowest MJPEG latency
  WiFi.setAutoReconnect(true);

#ifdef USE_STATIC_IP
  WiFi.config(LOCAL_IP, GATEWAY, SUBNET);
#endif

  WiFi.begin(active_ssid.c_str(), active_pass.c_str());
  Serial.printf("[WIFI] Connecting to %s", active_ssid.c_str());

  unsigned long start_ms = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - start_ms) < 15000) {
    delay(300);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[WIFI] Connected! IP: %s | RSSI: %d dBm\n",
                  WiFi.localIP().toString().c_str(),
                  WiFi.RSSI());
    Serial.printf("[AIRIS] Stream URL : http://%s:80/stream\n",
                  WiFi.localIP().toString().c_str());
    Serial.printf("[AIRIS] Status URL : http://%s:81/status\n",
                  WiFi.localIP().toString().c_str());
  } else {
    Serial.println("[WIFI] Connect timed out -> Falling back to Setup AP mode.");
    startSetupAP();
  }
}

// ============================================================================
// 7. ARDUINO ENTRY POINTS
// ============================================================================
void setup() {
  setCpuFrequencyMhz(240);  // 240MHz is plenty for 18 FPS MJPEG & lowers heat
  Serial.begin(115200);
  Serial.setDebugOutput(false);
  delay(500);
  Serial.println("\n=== AIris ESP32-S3 CAM Booting ===");

  if (!initCamera()) {
    Serial.println("[FATAL] Camera init failed. Restarting in 5s...");
    delay(5000);
    ESP.restart();
  }

  connectWiFi();
  startCameraServers();
}

void loop() {
  if (pending_restart && millis() >= restart_at_ms) {
    ESP.restart();
  }

  if (!ap_setup_mode) {
    unsigned long now_ms = millis();
    if (now_ms - last_wifi_check_ms >= WIFI_CHECK_INTERVAL_MS) {
      last_wifi_check_ms = now_ms;
      if (WiFi.status() != WL_CONNECTED) {
        Serial.println("[WIFI] Connection lost. Reconnecting...");
        WiFi.disconnect();
        WiFi.begin(active_ssid.c_str(), active_pass.c_str());
      }
    }
  }
  delay(100);
}
