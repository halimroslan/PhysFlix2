# 🧭 PROJECT FLOW & LIVING ARCHITECTURE: PHYSFLIX SPM

> **Status Semasa:** Mod Guru, laporan pelajar dan permohonan tukar Kod Sekolah ✅ LIVE | Pemantauan penggunaan sebenar ⏳  
> **Tarikh Kemas Kini Terakhir:** 2026-11-29  
> **Direktori Utama Projek:** `/Users/halimroslan/Desktop/Kod Sumber (Antigravity)/PhysFlix SPM`  
> **Aplikasi Live (Vercel):** [https://physflix.vercel.app](https://physflix.vercel.app)  
> **Pangkalan Data:** Supabase PostgreSQL (`yzurojadggyoxyxmmwof`)  
> **GitHub Repos:** 
> - `origin`: [https://github.com/halimroslan/PhysFlix4.git](https://github.com/halimroslan/PhysFlix4.git)
> - `physflix2-origin`: [https://github.com/halimroslan/PhysFlix2.git](https://github.com/halimroslan/PhysFlix2.git)
> - `old-origin`: [https://github.com/halimroslan/PhysicsSPMFlix.git](https://github.com/halimroslan/PhysicsSPMFlix.git)

---

## 1. 🎯 Ringkasan Eksekutif & Skop Projek
Platform penstriman video pengajaran Fizik SPM interaktif bertaraf premium ("Netflix untuk Fizik SPM"). Mengandungi 29 modul video Tingkatan 5 (Bab 1 - 7), modul Tingkatan 4, makmal maya MyHomePhysics Lab, AI Physics Tutor terbenam, papan analitik masa nyata (Developer Analytic Board), dan gerbang pembayaran FPX dalam talian rasmi ToyyibPay.

---

## 2. 📊 Status Fasa & Kemajuan Terkini

| Fasa | Nama Modul / Tugasan | Status | Catatan / Output Utama |
| :---: | :--- | :---: | :--- |
| **Fasa 1** | **Seni Bina UI & Penstriman Asas** | ✅ Selesai | Tema Netflix Dark Cinematic, sistem tab T4/T5, pemain video HLS/MP4 responsif. |
| **Fasa 2** | **Autentikasi Google & Profil Supabase** | ✅ Selesai | Log masuk akaun Google & DELIMa Moe-DL, jadual `profiles`, `user_activity`, pengesanan superadmin. |
| **Fasa 3** | **Sistem Soal Jawab (Q&A) & AI Tutor** | ✅ Selesai | Integrasi OpenRouter/Gemini Flash, penapisan komen automatik, sokongan semakan guru. |
| **Fasa 4** | **Gerbang Pembayaran ToyyibPay & Analytic Board** | ✅ Selesai | - Wajibkan input manual Nama Penuh & No Tel pada modal checkout.\n- Integrasi API ToyyibPay FPX (`create-bill`, `return`, `callback`).\n- Kad metrik *Jumlah Murid Berdaftar (Premium/ Subscription)* di Developer Analytic Board.\n- Migrasi kolum `profiles` di Supabase (`is_premium`, `premium_expires_at`, `phone_number`, `trial_started_at`, `trial_expires_at`).\n- **Free Trial 6 Bulan T5:** Kandungan Tingkatan 5 ditukar kepada percubaan percuma 6 bulan automatik pada klik pertama video T5, dengan lencana dinamik Hero/Cards dan pemantauan masa nyata di Analytic Board.\n- Mekanisme query fault-tolerant 3-peringkat & binaan Vercel 100% lulus. |
| **Fasa 5** | **Ujian Aliran Penuh Pembayaran Live & Video Player Hardening** | 🔄 Sedia Mula | Simulasi pembayaran RM30 FPX sebenar, pemantauan webhook callback ToyyibPay, kawalan kualiti penstriman video. |
| **Fasa 6** | **Eksport Invois PDF & Pemberitahuan WhatsApp** | ⏳ Perancangan | Janaan resit rasmi secara automatik untuk simpanan murid/ibu bapa. |

---

## 3. 🏛️ Seni Bina Teknikal & Peraturan Emas (Golden Invariants)

1. **Invariant 1 (Mandatory Manual Input for Payer Info):** Pengguna WAJIB memasukkan Nama Penuh dan Nombor Telefon yang sah secara manual di `PremiumCheckoutModal` sebelum butang bayar boleh diproses. Tiada fallback nombor palsu `0123456789`.
2. **Invariant 2 (Strict Phone Format Validation):** Nombor telefon wajib menepati format Malaysia (10-11 digit, bermula dengan `01`).
3. **Invariant 3 (Strict 1-Year Expiration Auto-Lock):** Langganan premium sah selama 365 hari dari tarikh transaksi berjaya (`premium_activated_at` hingga `premium_expires_at`). Selepas tempoh tamat, akses video premium dikunci secara automatik di peringkat pangkalan data dan cache pelanggan.
4. **Invariant 4 (Fault-Tolerant Analytics Queries):** Sebarang pertanyaan analitik pangkalan data mesti mempunyai fallback selamat supaya papan pemuka tidak pernah ranap jika terdapat perubahan skema.
5. **Invariant 5 (Verified Developer Accounts Only for Simulations):** Butang pintas ujian pembangun (*instant unlock simulation*) hanya boleh dilihat dan digunakan oleh emel pembangun yang sah dalam `DEV_TEST_EMAILS`.
6. **Invariant 6 (Automatic Tri-Repo Push):** Sebarang kemas kini produksi mesti ditolak (push) serentak ke ketiga-tiga remote git (`origin`, `physflix2-origin`, `old-origin`) untuk memastikan penyelarasan Vercel sempurna.
7. **Invariant 7 (Mandatory Backup Protocol):** Salinan fail asal wajib disandarkan sebelum sebarang pengubahsuaian fail kritikal dilakukan.
8. **Invariant 8 (Form 5 6-Month Free Trial Activation on First Play):** Mana-mana murid yang memainkan video Tingkatan 5 buat pertama kali mengaktifkan tempoh percubaan percuma 6 bulan (180 hari) secara automatik tanpa memerlukan kad kredit atau prabayaran. Akses disegerakkan ke localStorage dan Supabase profiles/user_activity, dan disekat semula secara automatik selepas 180 hari untuk mendorong langganan FPX.

---

## 4. 📁 Peta Fail & Aset Kritikal
- `src/components/PremiumCheckoutModal.tsx`: Tetingkap modal langganan dengan borang maklumat pembeli mandatori & gerbang FPX.
- `src/app/api/payment/toyyibpay/create-bill/route.ts`: Endpoint API penjana bil ToyyibPay FPX & sinkronisasi nombor telefon pelajar ke Supabase.
- `src/app/api/payment/toyyibpay/return/route.ts`: Pengendali pengalihan kejayaan/kegagalan transaksi daripada ToyyibPay.
- `src/app/api/payment/toyyibpay/callback/route.ts`: Webhook pelayan ToyyibPay untuk pengaktifan akaun automatik secara tak segerak (asynchronous).
- `src/components/AnalyticBoard.tsx`: Papan pemuka analitik pembangun dengan kad masa nyata murid premium, tontonan, suka, dan senarai profil.
- `supabase_schema.sql`: Skema rasmi pangkalan data Supabase PostgreSQL & RLS Policies.

---

## 5. 📝 Log Keputusan Teknikal (Mini-ADRs)
- **2026-09-24 (Penyelesaian Kunci Read-Only ToyyibPay):** ToyyibPay mengunci medan nama & telefon sekiranya dihantar oleh API peniaga. Keputusan dibuat untuk mewajibkan pengguna menaip nama dan telefon sendiri di aplikasi PhysFlix sebelum diarahkan ke ToyyibPay, menggantikan data palsu terdahulu.
- **2026-09-30 (Form 5 6-Month Free Trial on First Play):** Untuk meningkatkan penukaran pelajar dan penggunaan aktif modul SPM, semua modul Tingkatan 5 ditawarkan sebagai percubaan percuma 6 bulan (180 hari) bermula serta-merta pada klik pertama mana-mana video T5. Sistem menyimpan metadata tempoh percubaan secara berlapis (localStorage + Supabase video_stats JSONB + profiles table) dengan pertanyaan 3-peringkat toleran kegagalan bagi menyokong skema pangkalan data sedia ada.
- **2026-09-24 (Graceful Fallback Analytic Board):** Bagi mengelakkan ranapan skrin merah sekiranya kolum `is_premium` belum wujud, `AnalyticBoard` melaksanakan dwi-pertanyaan (dual-attempt query) dengan fallback ke kolum asas dan butang salin skrip SQL 1-klik untuk pentadbir.

---

## 6. ⏭️ Tindakan Seterusnya (Next Action Items)
- [ ] Lakukan ujian transaksi sebenar (Live RM30.00 FPX Test) melalui akaun murid bukan pembangun.
- [ ] Pantau kemasukan data sebenar nombor telefon dan tarikh tamat tempoh dalam jadual `profiles` di Supabase.
- [ ] Semak paparan status langganan pada kad analitik Developer Board selepas transaksi pertama selesai.

## 7. Mod Guru & Penghantaran Kemajuan (2026-11-25)
- Menu gambar profil → Mohon Akaun Guru → nama penuh, nama sekolah dan kod sekolah unik → menunggu kelulusan pembangun.
- Dashboard Guru muncul selepas MyHomePhysics Lab hanya untuk akaun guru yang diluluskan. Kod terikat kepada akaun; tidak memberikan hak pembangun/premium.
- Papan Skor dan Statistik Video T4/T5: kad di kanan tajuk menerima kod sekolah, nama penuh dan kelas dalam kad ringkas yang boleh dikembangkan. ID `PF-<UUID akaun>` kekal dan dijana daripada identiti log masuk.
- Hantar menyimpan snapshot video/peratus tontonan dan keputusan kuiz lengkap terkini. Skop all/T4/T5 berasingan; hantar semula mengemas kini snapshot skop sama.
- Guru melihat nama, kelas, ID unik, video/peratus dan kuiz/peratus. Laporan disusun terkini, 50 setiap halaman, dengan carian halaman dan muat semula.
- SQL: `supabase/migrations/202611250001_teacher_reports.sql` selepas skema asas. Tambah `user_activity.quiz_results`, `teacher_accounts`, `school_reports` dan tiga RPC. Penulisan laporan/guru hanya melalui RPC; RLS mengehadkan bacaan kepada peserta laporan.
- Semakan: `node --experimental-strip-types scripts/check-school-reports.mjs`, TypeScript, binaan produksi, ujian SQL sementara dan UI dengan Supabase olokan.
- Aktivasi produksi selesai pada 2026-11-25: kedua-dua migrasi telah dijalankan dan ujian peranan/RLS pada produksi lulus.

### Kelulusan Akaun Guru
- Hanya pembangun `abdulhalimroslan@gmail.com` dan `ahalimroslan@gmail.com` yang e-melnya disahkan boleh menilai permohonan melalui kad **Permohonan Akaun Guru** dalam Analytic Board. Kad memaparkan permohonan menunggu, nama penuh, sekolah, kod, ID akaun, tarikh serta butang Luluskan/Tolak.
- Akaun superadmin lain tidak mendapat hak kelulusan. SQL mengesahkan identiti melalui `auth.users`, bukan profil atau metadata pelanggan.
- Status pending/approved/rejected. Guru boleh menyemak status dan menghantar semula permohonan ditolak; perubahan nama/sekolah selepas lulus memerlukan semakan semula.
- Kod belum lulus tidak boleh menerima laporan; RLS menyekat akses laporan guru belum lulus. Semakan permohonan yang berubah ditolak untuk mengelakkan kelulusan maklumat lapuk.
- Migrasi `202611250001_teacher_reports.sql` dan `202611250002_teacher_approval.sql` telah diterapkan secara atomik pada Supabase produksi dan direkodkan dalam sejarah migrasi. Jangan jalankan semula skrip CREATE mentah.
- Ujian kelulusan: `npm exec --yes --package=@electric-sql/pglite@0.6.0 -- node scripts/check-teacher-approval.mjs`.

### Pengesahan Produksi
- Akaun pembangun abdulhalimroslan@gmail.com disahkan dalam auth.users.
- Ujian transaksi produksi dengan peranan authenticated membuktikan permohonan, Lulus/Tolak, penghantaran semula, laporan video/kuiz, semakan lapuk dan pengasingan RLS. Semua rekod ujian dibatalkan melalui ROLLBACK.
- Endpoint RPC kini tersedia; capaian tanpa log masuk ditolak dengan 401/42501. Aktivasi DB tidak memerlukan deploy semula Vercel.

### Checkpoint 2026-11-29
- Dashboard Guru: laporan pelajar tertutup secara lalai; klik nama untuk buka video/peratus dan kuiz/markah.
- Dua Developer disahkan: `abdulhalimroslan@gmail.com` dan `ahalimroslan@gmail.com`; Superadmin lain tidak diberi hak semakan.
- Guru diluluskan memohon kod baharu di Menu akaun → Profil Guru → Mohon Tukar Kod Sekolah. Developer semak melalui Permohonan Akaun Guru.
- Kod semasa dan akses guru kekal aktif semasa semakan; kelulusan menukar kod secara atomik. Laporan kekal terikat kepada UUID guru. Kod unik dan timestamp permohonan menghalang pertindihan serta semakan lapuk.
- Migrasi produksi aktif: `202611250001`, `202611250002`, `202611250003`, `202611280001`. Jangan jalankan semula CREATE mentah.
- Release ciri `c92f773`, dokumentasi `5b3d7f6`; semua tiga remote disegerakkan. Vercel `dpl_4VNUkMm2i6qqXuNj1ghhSM2fiBED` READY di https://physflix.vercel.app.
- Bukti sesi pembangunan: build, lint terfokus, PGlite suite, UI desktop/mudah alih olokan dan semakan izin produksi lulus. Tiada ujian baharu diperlukan untuk checkpoint dokumentasi.
- Seterusnya: pantau permohonan tukar kod sebenar dan keputusan Developer; tunggu arahan pembangunan baharu.
