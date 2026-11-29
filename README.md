# NetAcad Pokoe Jos

> **BUAT PEMUDA MALAZ.** — Ekstensi Chrome (Manifest V3) untuk membantu mengerjakan kuis modul hingga Checkpoint/Final Exam di **Cisco Networking Academy** (`*.netacad.com` & `*.netacad.net`).

Dibangun 100% menggunakan **Vanilla JavaScript (ES Modules)**, HTML5, dan CSS3 tanpa framework maupun bundler, serta mendukung struktur **hybrid Light DOM + nested Shadow DOM** dan **dual-frame SPA** pada platform NetAcad terbaru.

---

## Fitur Utama

### 1. Native Solver (Tanpa AI)
- Membaca kunci jawaban langsung dari file kurikulum `components.json` untuk kuis latihan modul (*Check Your Understanding*).
- Mendukung **7 tipe soal**: Pilihan Ganda (`basic`), Matching (`match`), Dropdown (`dropdownSelect`), Yes/No (`yesNo`), Open Text Input (`openTextInput`), Fill in the Blanks (`fillBlanks`), dan Table Dropdown (`tableDropdown`).
- Tersedia shortcut **`Ctrl + Hover`** langsung di opsi jawaban.

### 2. AI Assistant & Visual Extractor (Checkpoint / Final Exam)
- Otomatis aktif sebagai *fallback* pada soal yang tidak menyediakan `components.json` (seperti Checkpoint & Final Exam).
- Mendukung 3 provider AI: **OpenAI (ChatGPT)**, **Google Gemini**, dan **DeepSeek**.
- **4 Mode Jawaban AI:**
  - `letter-only` — Hanya huruf jawaban (mis. `A` atau `A, C`).
  - `brief` — Huruf + teks jawaban ringkas.
  - `hint` — Petunjuk tanpa langsung membocorkan jawaban.
  - `full-academic` — Jawaban lengkap beserta penjelasan konsep.
- **Floating AI Toaster** yang bisa digeser (*drag & drop*) di atas iframe dan menyimpan posisi terakhir.
- **Tombol Copy** untuk menyalin pertanyaan, daftar opsi, URL gambar topologi, dan link PDF ke clipboard.

### 3. Auto-Click Jawaban AI
- Saat mode jawaban diset ke **`letter-only`**, ekstensi otomatis mengklik pilihan jawaban (single maupun multiple choice) sesuai balasan AI tanpa meng-uncheck opsi yang sudah terpilih.

### 4. Solve All (Auto-Solve & Auto-Advance Loop)
- Satu klik dari popup untuk menjawab semua soal secara berurutan: **pilih jawaban → tunggu tombol Submit aktif → klik Submit → tutup modal feedback → lanjut ke soal berikutnya**.
- Dilengkapi tombol **Stop Solving**, pengaman anti-infinite loop, proteksi tombol terlarang (tidak akan mengklik `Reset`, `Retry`, `Skip`, atau `Finish Exam`), dan jeda aman anti rate-limit API.

### 5. Mode Stealth / Panic Button (`Alt + H`)
- Menyembunyikan atau menampilkan seluruh tombol **Solve/Copy** dan kotak **AI Toast** secara instan di semua frame (baik LMS Shell luar maupun iframe `Course content`), termasuk saat berpindah bab di SPA.

---

## Shortcut Keyboard

| Shortcut | Fungsi |
| :--- | :--- |
| **`Alt + H`** | Toggle **Stealth Mode** (sembunyikan/tampilkan semua UI ekstensi & hentikan Solve All) |
| **`Esc`** | Hentikan loop **Solve All** secara darurat |
| **`Ctrl + Hover`** | Isi otomatis jawaban pada kuis modul (Native Mode) |

---

## Cara Instalasi (Load Unpacked)

1. Clone repository ini atau download sebagai ZIP lalu ekstrak:
   ```bash
   git clone [https://github.com/Ottomskuy/halah-netacrot.git](https://github.com/Ottomskuy/halah-netacrot.git)
   ```
2. Buka browser berbasis Chromium (Chrome, Edge, Brave, Opera), lalu masuk ke:
   ```text
   chrome://extensions
   ```
3. Aktifkan **Developer mode** di pojok kanan atas.
4. Klik **Load unpacked**, lalu pilih folder hasil clone/ekstrak repository ini.
5. Pin ekstensi di toolbar browser dan buka halaman kursus NetAcad (refresh halaman jika sudah terbuka sebelumnya).

---

## Cara Penggunaan

1. **Kuis Modul (Native Mode):**
   - Buka popup ekstensi dan pastikan **Solve & Copy Buttons** aktif (matikan **AI Mode**).
   - Klik tombol **Solve** di tiap soal, gunakan `Ctrl + Hover`, atau klik **Solve All** di popup.
2. **Checkpoint / Final Exam (AI Mode):**
   - Buka popup → klik ikon **Settings (⚙)** → pilih **AI Provider**, **Model**, masukkan **API Key**, dan pilih **AI Answer Mode** (gunakan **`letter-only`** agar fitur *Auto-Click* berjalan).
   - Simpan pengaturan, nyalakan **AI Mode**, lalu klik **Solve** atau **Solve All**.

> **Privasi API Key:** API Key hanya disimpan secara lokal di browser (`chrome.storage.local`) dan dikirim langsung ke endpoint provider AI yang dipilih tanpa server perantara.

---

## Struktur Proyek

```text
├── manifest.json                 # Konfigurasi Manifest V3
├── background/
│   └── background.js             # Service Worker: proxy API AI & interceptor components.json
├── content/
│   ├── loader.js                 # Dynamic ES Module loader (entry point)
│   ├── domHelper.js              # Traversal hybrid Light DOM, nested Shadow DOM & iframe
│   ├── content.js                # Native Solver berbasis components.json (7 tipe soal)
│   ├── ui-manager.js             # Injeksi tombol Solve & Copy untuk soal native
│   ├── visual-extractor.js       # Scraper visual untuk Checkpoint / Final Exam
│   ├── ai-auto-clicker.js        # Auto-click jawaban AI (mode letter-only)
│   ├── ai-toaster.js             # Jendela toast mengambang (draggable) untuk output AI
│   ├── stealth-manager.js        # Pengelola Stealth Mode (Alt + H) lintas frame
│   └── solve-all-engine.js       # Engine Auto-Solve & Auto-Advance Loop
├── popup/
│   ├── popup.html                # UI Popup & Modal Settings
│   ├── popup.js                  # Logika kontrol, sinkronisasi storage & messaging
│   └── popup.css                 # Styling dark glassmorphism
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png

```

## Credits & Acknowledgements

Proyek ini merupakan hasil modifikasi dan pengembangan lebih lanjut (*fork/remix*) dari proyek-proyek berikut:

- **[NetAcad Genius](https://ko-fi.com/adam_walker)** (v1.5.0) — Sebagai basis kode utama (*Native Solver*, *AI Assistant*, *Visual Extractor*, *Floating AI Toaster*, dan antarmuka *Popup*). Terima kasih sebesar-besarnya kepada pembuat aslinya (**Adam Walker**).
- **MeowCad** — Basis arsitektur *native solver* awal berbasis `components.json` dan traversal Shadow DOM (`meowcad-*`) yang menjadi fondasi deteksi kuis modul di dalam proyek ini.

---

### Perubahan & Penambahan pada Versi Ini (NetAcad Pokoe Jos)
- Dukungan traversal **hybrid Light DOM + nested Shadow DOM** dan **dual-frame SPA** untuk struktur NetAcad terbaru.
- Penambahan fitur **Auto-Click Jawaban AI** pada mode `letter-only`.
- Penambahan **Solve All (Auto-Solve & Auto-Advance Loop)** lengkap dengan tombol *Stop Solving*, shortcut `Esc`, dan proteksi tombol terlarang.
- Penambahan **Mode Stealth / Panic Button (`Alt + H`)** lintas frame.
- Perbaikan endpoint model dinamis untuk **Google Gemini** dan penyesuaian konfigurasi lokal Manifest V3.

---

## Disclaimer

Proyek ini dibuat untuk tujuan pembelajaran, eksplorasi arsitektur Web Components/Chrome Extension (Manifest V3), dan penggunaan pribadi. Segala risiko penggunaan sepenuhnya menjadi tanggung jawab pengguna.

