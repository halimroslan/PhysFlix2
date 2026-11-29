# 🗺️ ROADMAP & MILESTONES: PHYSFLIX SPM

## Fasa Semasa: Mod Guru & Pertukaran Kod Sekolah LIVE ✅ | Pemantauan Penggunaan Sebenar

---

### Milestone 1: Teras Aplikasi & Pengesahan Pengguna ✅
- [x] Reka bentuk UI tema Netflix Cinematic Dark Mode responsif.
- [x] Integrasi autentikasi Google / DELIMa melalui Supabase Auth.
- [x] Pemain video pengajaran Fizik T4 & T5 SPM dengan senarai main bab.
- [x] Sistem penanda buku (bookmarks) dan sejarah tontonan disimpan dalam `user_activity`.

---

### Milestone 2: Penglibatan Pelajar & AI Tutor ✅
- [x] Sistem soal jawab interaktif (Q&A) di bawah setiap video pelajaran.
- [x] AI Physics Assistant dikuasakan oleh model LLM pantas melalui OpenRouter.
- [x] Sistem penapisan komen sensitif dan semakan jawapan rasmi guru.

---

### Milestone 3: Pengewangan (Monetization) & Gerbang FPX Rasmi ✅
- [x] Integrasi penuh dengan gerbang pembayaran rasmi ToyyibPay FPX.
- [x] Borang mandatori nama penuh & nombor telefon pelajar di tetingkap checkout.
- [x] Penguatkuasaan tamat tempoh automatik 1 tahun (365 hari) bagi akaun premium.
- [x] Pengasingan ketat mod ujian pembangun daripada akaun pelajar biasa.
- [x] Modul Tingkatan 5 ditawarkan sebagai Percubaan Percuma 6 Bulan (180 hari) automatik pada klik pertama.

---

### Milestone 4: Analitik Pembangun Masa Nyata (Developer Analytic Board) ✅
- [x] Pengiraan jumlah keseluruhan murid berdaftar (`totalUsers`).
- [x] Pengiraan masa nyata *Jumlah Murid Berdaftar (Premium/ Subscription)* (`totalPremiumUsers`).
- [x] Kaunter tontonan sebenar (`views`) dan tanda suka (`likes`) dengan pencegahan ranapan.
- [x] Jadual pemantauan profil lengkap dengan status langganan, nombor telefon, dan tarikh luput.
- [x] Pemantauan status murid Trial Aktif dan baki hari percuma dalam jadual Analytic Board dengan pertanyaan toleran kegagalan.

---

### Milestone 5: Pengukuhan Pengeluaran & Skalabiliti (Akan Datang) 🔄
- [ ] Ujian transaksi langsung (end-to-end live payment flow).
- [ ] Pengoptimuman penimbalan video HLS & CDN cache.
- [ ] Modul janaan resit invois PDF muat turun bagi setiap pembelian FPX.

---

### Milestone 6: Mod Guru & Laporan Kemajuan Sekolah
- [x] Kad laporan di Papan Skor, Statistik Video T4 dan T5.
- [x] Kod sekolah, nama penuh, kelas dan ID unik pelajar.
- [x] Permohonan guru dengan kod unik; Dashboard Guru selepas MyHomePhysics Lab hanya selepas diluluskan.
- [x] Snapshot video/peratus tontonan dan kuiz/peratus markah, penghantaran semula.
- [x] Migrasi SQL, RLS, simpanan keputusan kuiz serta ujian tempatan.
- [x] Jalankan migrasi pada Supabase produksi dan sahkan aliran menggunakan peranan auth guru/pelajar serta pembangun dalam transaksi ujian yang dibatalkan.
- [x] Kad Permohonan Akaun Guru dalam Analytic Board; hanya Developer abdulhalimroslan@gmail.com dan ahalimroslan@gmail.com boleh Luluskan/Tolak.
- [x] Status pending/approved/rejected, semakan status, penghantaran semula dan semakan semula perubahan profil.
- [x] Kad laporan minimal dengan details/summary; ujian kelulusan SQL dan UI desktop/mudah alih.
- [x] Aktifkan kedua-dua migrasi sekolah/guru pada Supabase produksi.

### Milestone 7: Pertukaran Kod Sekolah — LIVE (2026-11-28)
- [x] Permohonan kod baharu untuk guru diluluskan, semakan status dan hantar semula.
- [x] Kelulusan/penolakan oleh kedua-dua Developer; kod lama aktif sehingga lulus.
- [x] Kod unik, semakan lapuk ditolak dan laporan pelajar dikekalkan.
- [x] Migrasi `202611280001` aktif, ujian DB/UI/build/lint lulus, GitHub dan Vercel dikemas kini.
- [ ] Pantau permohonan kod sebenar pertama serta keputusan Developer.
