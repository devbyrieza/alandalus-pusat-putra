/**
 * Jadwal Seleksi API — Main data endpoint for the dashboard.
 *
 * Returns:
 * - Grup A test completion status (akademik, kepribadian, kesiapan)
 * - Grup B available sessions and booked schedules
 * - Condition state (jadwal tersedia or belum)
 * - Triggers notification enqueue (flag-guarded, no duplicate)
 */

import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import {
  enqueueWhatsapp,
  buildMessageJadwalBelum,
  buildMessageJadwalLangsungTersedia } from "@/lib/whatsapp-queue";
import { syncPendaftarStatus } from "@/lib/status-sync";

function getExamCategory(title: string): string {
  const t = title.toLowerCase();
  if (t.includes("quran") || t.includes("qur'an") || t.includes("bacaan") || t.includes("hafalan")) return "QURAN";
  if (t.includes("arab") || t.includes("lisan")) return "LISAN_ARAB";
  // W_ORTU must be checked BEFORE W_SANTRI because titles often contain "Orangtua/Wali Santri"
  if (
    t.includes("cawalsan") ||
    t.includes("ortu") ||
    t.includes("orang tua") ||
    t.includes("orangtua") ||
    t.includes("wali")
  ) {
    return "W_ORTU";
  }
  if (t.includes("calsan") || t.includes("santri")) return "W_SANTRI";
  return "OTHER";
}

function sanitizeTitle(title: string): string {
  // Remove anything in parentheses (e.g. examiner names)
  let clean = title.replace(/\s*\(.*?\)\s*/g, "").trim();
  
  // Expand Pewawancara/Penguji Calsan/Cawalsan
  clean = clean.replace(/Pewawancara Calsan/gi, "Pewawancara Calon Santri");
  clean = clean.replace(/Pewawancara Cawalsan/gi, "Pewawancara Calon Orang Tua/Wali Santri");
  clean = clean.replace(/Penguji Calsan/gi, "Penguji Calon Santri");
  clean = clean.replace(/Penguji Cawalsan/gi, "Penguji Calon Orang Tua/Wali Santri");

  // Expand generic Wawancara Santri / Ortu / Orang Tua
  clean = clean.replace(/Wawancara Santri/gi, "Wawancara Calon Santri");
  clean = clean.replace(/Wawancara Ortu/gi, "Wawancara Calon Orang Tua/Wali Santri");
  clean = clean.replace(/Wawancara Orang Tua/gi, "Wawancara Calon Orang Tua/Wali Santri");

  // Expand Calsan
  clean = clean.replace(/calsan/gi, "Calon Santri");

  // Expand Cawalsan
  clean = clean.replace(/cawalsan/gi, "Calon Orang Tua/Wali Santri");

  // Clean up potential double "Calon" or other artifacts
  clean = clean.replace(/Calon Santri Santri/gi, "Calon Santri");
  clean = clean.replace(/Calon Calon/gi, "Calon");
  
  return clean;
}

async function getSession() {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get("al_session");
  if (!sessionCookie) return null;
  try {
    return JSON.parse(sessionCookie.value);
  } catch {
    return null;
  }
}

// JADWAL H+1 s/d H+14 (Maksimal 2 Pekan):
// 1. Pendaftar hanya dapat memilih jadwal mulai BESOK (H+1). Jadwal hari ini tidak dapat dipilih.
// 2. Pendaftar hanya dapat memilih jadwal maksimal 14 hari (2 pekan) ke depan.
function getEarliestSelectableDate(): Date {
  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
  const nowWIB = new Date(Date.now() + WIB_OFFSET_MS);
  return new Date(
    Date.UTC(
      nowWIB.getUTCFullYear(),
      nowWIB.getUTCMonth(),
      nowWIB.getUTCDate() + 1,
      0, 0, 0, 0
    ) - WIB_OFFSET_MS,
  );
}

function getLatestSelectableDate(): Date {
  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
  const nowWIB = new Date(Date.now() + WIB_OFFSET_MS);
  return new Date(
    Date.UTC(
      nowWIB.getUTCFullYear(),
      nowWIB.getUTCMonth(),
      nowWIB.getUTCDate() + 14,
      23, 59, 59, 999
    ) - WIB_OFFSET_MS,
  );
}

export async function GET(request: Request) {
  const session = await getSession();
  
  const { searchParams } = new URL(request.url);
  const targetPendaftarId = searchParams.get("pendaftarId");

  let pendaftarId = "";
  let isAdminBypass = false;

  if (session?.role === "admin_super" || session?.role === "admin" || session?.role === "penguji") {
    if (targetPendaftarId) {
      pendaftarId = targetPendaftarId;
      isAdminBypass = true;
    } else {
      return NextResponse.json({ error: "Unauthorized or missing pendaftarId" }, { status: 401 });
    }
  } else if (session?.role === "pendaftar") {
    pendaftarId = session.id;
  } else {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await syncPendaftarStatus(pendaftarId);

    // 1. Fetch pendaftar with notification flags and status
    const pendaftar = await prisma.pendaftar.findUnique({
      where: { id: pendaftarId },
      select: {
        id: true,
        nama_lengkap: true,
        no_hp: true,
        status_pendaftaran: true,
        data_lengkap: true,
        jenis_kelamin: true,
        jenjang: true,
        notif_belum_jadwal_terkirim: true,
        notif_jadwal_tersedia_terkirim: true,
        notif_hasil_tes_terkirim: true,
        orang_tua: {
          select: {
            no_hp_ayah: true,
            no_hp_ibu: true,
          },
        },
      },
    });

    if (!pendaftar) {
      return NextResponse.json(
        { error: "Data pendaftar tidak ditemukan" },
        { status: 404 },
      );
    }

    // --- ACCESS GUARD: Terbuka setelah data lengkap; dokumen tidak lagi menjadi penghalang ---
    const ALLOWED_STATUSES = [
      "data_completed",
      "docs_uploaded",
      "docs_incomplete",
      "docs_rejected",
      "rejected",
      "docs_verified",
      "selection",
      "testing",
      "scheduled",
      "tested",
      "announced",
      "accepted",
      "enrolled",
      "enrolled_full",
    ];
    const DATA_COMPLETE_STATUSES = ["paid", "verified"];

    let hasCompleteData = false;
    if (pendaftar.data_lengkap) {
      try {
        const dl: any =
          typeof pendaftar.data_lengkap === "string"
            ? JSON.parse(pendaftar.data_lengkap)
            : pendaftar.data_lengkap;
        hasCompleteData = Boolean(
          dl &&
            typeof dl === "object" &&
            dl.santri?.nama_lengkap &&
            dl.santri?.nik &&
            (dl.ayah?.nama_lengkap || dl.ayah?.nama) &&
            (dl.ibu?.nama_lengkap || dl.ibu?.nama),
        );
      } catch {
        hasCompleteData = false;
      }
    }

    const isLocked =
      !ALLOWED_STATUSES.includes(pendaftar.status_pendaftaran || "") &&
      !(
        DATA_COMPLETE_STATUSES.includes(pendaftar.status_pendaftaran || "") &&
        hasCompleteData
      );

    if (isLocked && !isAdminBypass) {
      return NextResponse.json({
        data: {
          locked: true,
          message:
            "Tahap Seleksi & Seleksi Online akan terbuka setelah data pendaftaran Anda lengkap. Berkas tetap dapat dilengkapi bersamaan dengan seleksi.",
          current_status: pendaftar.status_pendaftaran } });
    }

    // ── EARLY EXIT: Seleksi sudah selesai & pendaftar sudah accepted/enrolled ──
    // Tampilkan halaman "Seleksi Selesai" daripada form jadwal
    const SELEKSI_DONE_STATUSES = ["accepted", "enrolled"];
    if (SELEKSI_DONE_STATUSES.includes(pendaftar.status_pendaftaran || "")) {
      return NextResponse.json({
        data: {
          condition: "seleksi_selesai",
          current_status: pendaftar.status_pendaftaran,
          grupA: {
            akademik: { completed: true, label: "Kemampuan Dasar Akademik" },
            kepribadian: { completed: true, label: "Identifikasi Kepribadian" },
            kesiapan: { completed: true, label: "Seleksi Kesiapan" } },
          grupB: { hasSchedules: false, availableSlots: [], booked: [] },
          progress: { completed: 6, total: 6, percentage: 100 } } });
    }

    // 2. Fetch Grup A — Online test completion status
    const nilaiUjian = await prisma.nilaiUjian.findMany({
      where: { pendaftar_id: pendaftarId },
      select: { score_akademik: true, score_kepribadian: true, score_kesiapan: true, detail_akademik: true, detail_kepribadian: true, detail_kesiapan: true, nilai_tes_quran: true, detail_quran: true, nilai_wawancara_santri: true, detail_wawancara: true, nilai_wawancara_ortu: true, detail_cawalsan: true } });

    // Combine to check completion
    const hasAkademik = nilaiUjian.some(
      (n) => n.score_akademik !== null || n.detail_akademik !== null,
    );
    const hasKepribadian = nilaiUjian.some(
      (n) => n.score_kepribadian !== null || n.detail_kepribadian !== null,
    );
    const hasKesiapan = nilaiUjian.some(
      (n) => n.score_kesiapan !== null || n.detail_kesiapan !== null,
    );

    const grupA = {
      akademik: { completed: hasAkademik, label: "Kemampuan Dasar Akademik" },
      kepribadian: {
        completed: hasKepribadian,
        label: "Identifikasi Kepribadian" },
      kesiapan: { completed: hasKesiapan, label: "Seleksi Kesiapan" } };

    // 3. Fetch Grup B — Available exam sessions (future, active within H+1 to H+14 window)
    const availableSessions = await prisma.examSession.findMany({
      where: {
        is_active: true,
        start_time: {
          gte: getEarliestSelectableDate(),
          lte: getLatestSelectableDate(),
        },
      },
      include: {
        _count: { select: { bookings: true } },
        creator: {
          select: {
            id: true,
            role: true,
            secondary_roles: true,
          },
        },
      },
      orderBy: { start_time: "asc" } });

    // 4. Fetch booked schedules for this pendaftar
    const bookedJadwal = await prisma.jadwalUjian.findMany({
      where: { pendaftar_id: pendaftarId },
      include: {
        exam_session: {
          select: {
            id: true,
            title: true,
            start_time: true,
            end_time: true,
            location: true,
            notes: true,
            creator: {
              select: {
                id: true,
                full_name: true,
                google_meet_link: true,
              },
            },
          },
        },
        penguji_santri: { select: { id: true, full_name: true, google_meet_link: true } },
        penguji_ortu: { select: { id: true, full_name: true, google_meet_link: true } },
        penguji_quran: { select: { id: true, full_name: true, google_meet_link: true } },
        penguji_arab: { select: { id: true, full_name: true, google_meet_link: true } },
        penguji_hafalan: { select: { id: true, full_name: true, google_meet_link: true } },
        nilai_ujian: true,
      },
      orderBy: { created_at: "desc" },
    });

    // 5. Determine condition
    const hasGrupBSessions = availableSessions.length > 0;

    // 6. Trigger WhatsApp notifications (flag-guarded, async, non-blocking)
    // GUARD: Only notify if they have exactly ZERO existing schedules (past or future)
    // EXTRA GUARD: Only notify if status is 'paid' or 'docs_verified' (prevent 'tested'/'scheduled' alerts)
    const isEligibleForNotif = ["paid", "docs_verified"].includes(
      pendaftar.status_pendaftaran,
    );

    if (pendaftar.no_hp && bookedJadwal.length === 0 && isEligibleForNotif) {
      if (!hasGrupBSessions && !pendaftar.notif_belum_jadwal_terkirim) {
        // Kondisi 1: No sessions yet, send "jadwal belum tersedia"
        const message = buildMessageJadwalBelum(pendaftar.nama_lengkap);
        enqueueWhatsapp({
          pendaftarId: pendaftar.id,
          phone: pendaftar.no_hp,
          jenisNotif: "jadwal_belum",
          messageContent: message }).catch((err) => console.error("Enqueue jadwal_belum error:", err));
      } else if (
        hasGrupBSessions &&
        !pendaftar.notif_jadwal_tersedia_terkirim
      ) {
        // Kondisi 2: Sessions available from the start (or passively), send "jadwal langsung tersedia"
        const message = buildMessageJadwalLangsungTersedia(
          pendaftar.nama_lengkap,
        );
        enqueueWhatsapp({
          pendaftarId: pendaftar.id,
          phone: pendaftar.no_hp,
          jenisNotif: "jadwal_langsung_tersedia",
          messageContent: message }).catch((err) =>
          console.error("Enqueue jadwal_langsung_tersedia error:", err),
        );
      }
    }

    // 7. Build response
    
    // Transform booked jadwal — expand 1 row into multiple entries if multiple examiners/categories are plotted on it
    const CATEGORY_LABELS: Record<string, string> = {
      QURAN: "Tes Bacaan Al-Qur'an",
      W_SANTRI: "Wawancara Calon Santri",
      W_ORTU: "Wawancara Calon Orang Tua/Wali Santri",
      LISAN_ARAB: "Tes Lisan Bahasa Arab",
      HAFALAN: "Tes Hafalan Al-Qur'an",
    };

    const booked: any[] = [];
    for (const j of bookedJadwal) {
      const rawTitle = j.exam_session?.title || "Seleksi Santri Baru";
      const baseCat = getExamCategory(rawTitle);
      const hasScoreQuran = j.nilai_ujian?.some((n: any) => {
        const q = n.detail_quran as any;
        return n.nilai_tes_quran != null || !!(q && typeof q === "object" && (q.rekomendasi || q.nama_penguji));
      });
      const hasScoreSantri = j.nilai_ujian?.some((n: any) => {
        const w = n.detail_wawancara as any;
        return n.nilai_wawancara_santri != null || !!(w && typeof w === "object" && (w.rekomendasi || w.nama_penguji));
      });
      const hasScoreOrtu = j.nilai_ujian?.some((n: any) => {
        const c = n.detail_cawalsan as any;
        return n.nilai_wawancara_ortu != null || !!(c && typeof c === "object" && (c.rekomendasi || c.nama_penguji));
      });

      const cats = new Set<string>();
      if (baseCat !== "OTHER") cats.add(baseCat);
      if (j.penguji_quran_id || j.penguji_hafalan_id) cats.add("QURAN");
      if (j.penguji_santri_id) cats.add("W_SANTRI");
      if (j.penguji_ortu_id) cats.add("W_ORTU");
      if (j.penguji_arab_id) cats.add("LISAN_ARAB");
      if (cats.size === 0) cats.add(baseCat);

      let idx = 0;
      for (const cat of cats) {
        const meetLink =
          (cat === "QURAN" && (j.penguji_quran?.google_meet_link || j.penguji_hafalan?.google_meet_link || (j as any).zoom_link_quran)) ||
          (cat === "W_ORTU" && (j.penguji_ortu?.google_meet_link || (j as any).zoom_link_ortu)) ||
          (cat === "W_SANTRI" && (j.penguji_santri?.google_meet_link || (j as any).zoom_link_santri)) ||
          (cat === "LISAN_ARAB" && (j.penguji_arab?.google_meet_link || (j as any).zoom_link_arab)) ||
          (cat === "HAFALAN" && (j.penguji_hafalan?.google_meet_link || (j as any).zoom_link_hafalan)) ||
          j.google_meet_link ||
          j.online_test_link ||
          (j.exam_session?.location?.startsWith("http") ? j.exam_session.location : null) ||
          j.exam_session?.creator?.google_meet_link ||
          null;

        const isBase = cat === baseCat || idx === 0;
        const title = cat === baseCat ? sanitizeTitle(rawTitle) : (CATEGORY_LABELS[cat] || sanitizeTitle(rawTitle));
        const waktuMulai =
          cat === "W_ORTU"
            ? j.waktu_mulai_ortu || j.exam_session?.start_time || j.waktu_mulai_santri
            : j.exam_session?.start_time || j.waktu_mulai_santri;
        const waktuSelesai =
          cat === "W_ORTU"
            ? j.waktu_selesai_ortu || j.exam_session?.end_time || j.waktu_selesai_santri
            : j.exam_session?.end_time || j.waktu_selesai_santri;
        const lokasi =
          cat === "W_ORTU"
            ? j.tempat_ortu || j.exam_session?.location || j.tempat_santri
            : j.exam_session?.location || j.tempat_santri;

        booked.push({
          id: isBase ? j.id : `${j.id}__${cat}`,
          jenis_ujian: title,
          category: cat,
          tanggal_ujian: j.tanggal_ujian,
          waktu_mulai: waktuMulai,
          waktu_selesai: waktuSelesai,
          lokasi,
          keterangan: j.catatan || j.exam_session?.notes,
          online_test_link: j.online_test_link,
          meet_link: meetLink,
          status_santri: hasScoreSantri ? "completed" : j.status_santri,
          status_quran: hasScoreQuran ? "completed" : j.status_quran,
          status_ortu: hasScoreOrtu ? "completed" : j.status_ortu,
        });
        idx++;
      }
    }

    // --- OFFLINE/MANUAL SCORE HANDLING ---
    // Jika admin sudah menginput nilai secara manual (offline) tanpa melalui booking jadwal,
    // kita perlu membuat entri "booked" sintetis agar UI pendaftar menunjukkan "Selesai".
    
    // Check if they have scores but NO booking
    const hasQuranBooking = booked.some((b) => b.category === "QURAN");
    const hasWawancaraSantriBooking = booked.some((b) => b.category === "W_SANTRI");
    const hasWawancaraOrtuBooking = booked.some((b) => b.category === "W_ORTU");
    
    // Look at nilaiUjian from earlier
    const userNilai = nilaiUjian.length > 0 ? nilaiUjian[0] : null;
    
    if (userNilai) {
      // Helper function to check score existence robustly
      const checkScore = (scoreField: any, detailField: any, rekomendasiField: string) => {
        if (scoreField !== null) return true;
        if (detailField && typeof detailField === 'object') {
          return !!detailField[rekomendasiField] || !!detailField.nama_penguji;
        }
        return false;
      };

      // 1. Quran
      if (!hasQuranBooking && checkScore((userNilai as any).nilai_tes_quran, (userNilai as any).detail_quran, 'rekomendasi')) {
        booked.push({
          id: "SYNTHETIC_QURAN",
          jenis_ujian: "Ujian Tahfidz/Al Qur'an (Admin/Jalur Khusus)",
          tanggal_ujian: new Date() as any,
          waktu_mulai: "00:00",
          waktu_selesai: "00:00", // Makes isSelesai = true in UI
          lokasi: "-",
          keterangan: "Nilai telah disesuaikan oleh sistem/admin",
          category: "QURAN" });
      }

      // 2. Wawancara Santri
      if (!hasWawancaraSantriBooking && checkScore((userNilai as any).nilai_wawancara_santri, (userNilai as any).detail_wawancara, 'rekomendasi')) {
        booked.push({
          id: "SYNTHETIC_W_SANTRI",
          jenis_ujian: "Wawancara Calon Santri (Admin/Jalur Khusus)",
          tanggal_ujian: new Date() as any,
          waktu_mulai: "00:00",
          waktu_selesai: "00:00",
          lokasi: "-",
          keterangan: "Nilai telah disesuaikan oleh sistem/admin",
          category: "W_SANTRI" });
      }

      // 3. Wawancara Ortu
      if (!hasWawancaraOrtuBooking && checkScore((userNilai as any).nilai_wawancara_ortu, (userNilai as any).detail_cawalsan, 'rekomendasi')) {
        booked.push({
          id: "SYNTHETIC_W_ORTU",
          jenis_ujian: "Wawancara Calon Orang Tua/Wali (Admin/Jalur Khusus)",
          tanggal_ujian: new Date() as any,
          waktu_mulai: "00:00",
          waktu_selesai: "00:00",
          lokasi: "-",
          keterangan: "Nilai telah disesuaikan oleh sistem/admin",
          category: "W_ORTU" });
      }
    }
    // -------------------------------------

    // --- CROSS-EXAMINER DUAL-ROLE CONFLICT DETECTION ---
    // Fetch future bookings where examiners are already occupied
    const activeExaminerBookings = await prisma.jadwalUjian.findMany({
      where: {
        exam_session: {
          start_time: { gte: new Date() },
        },
      },
      select: {
        id: true,
        penguji_quran_id: true,
        penguji_santri_id: true,
        penguji_ortu_id: true,
        penguji_arab_id: true,
        exam_session: {
          select: {
            id: true,
            start_time: true,
            end_time: true,
            created_by: true,
          },
        },
      },
    });

    const isExaminerBusy = (session: any) => {
      if (!session.created_by) return false;

      // Sesi yang dibuat admin atau kuota > 1 adalah sesi umum / pool, bukan 1-on-1 penguji tunggal
      const creatorRole = session.creator?.role;
      if (creatorRole === "admin" || creatorRole === "admin_super") return false;
      if (session.quota > 1) return false;

      const sStart = new Date(session.start_time).getTime();
      const sEnd = new Date(session.end_time).getTime();
      if (isNaN(sStart) || isNaN(sEnd)) return false;

      return activeExaminerBookings.some((b) => {
        // Exclude the session itself if it is the one booked
        if (b.exam_session?.id === session.id) return false;

        // Hanya cek bentrok jika pembuat sesi secara spesifik bertugas sebagai penguji di booking lain
        const isThisExaminer =
          b.penguji_quran_id === session.created_by ||
          b.penguji_santri_id === session.created_by ||
          b.penguji_ortu_id === session.created_by ||
          b.penguji_arab_id === session.created_by;

        if (!isThisExaminer || !b.exam_session) return false;

        const bStart = new Date(b.exam_session.start_time).getTime();
        const bEnd = new Date(b.exam_session.end_time).getTime();
        if (isNaN(bStart) || isNaN(bEnd)) return false;

        // Check overlapping intervals: [sStart, sEnd) overlaps with [bStart, bEnd)
        return sStart < bEnd && sEnd > bStart;
      });
    };

    // Filter slots for SMA vs Non-SMA
    const cleanJenjang = (pendaftar.jenjang || "").toUpperCase();
    const isSMA =
      cleanJenjang.includes("SMA") ||
      cleanJenjang.includes("MA") ||
      cleanJenjang.includes("IL");

    let filteredSessions = availableSessions;
    if (!isSMA) {
      filteredSessions = filteredSessions.filter(
        (s) => getExamCategory(s.title || "") !== "LISAN_ARAB",
      );
    }

    const slotMap = new Map<string, any>();

    filteredSessions.forEach((s) => {
      const busy = isExaminerBusy(s);
      const isFull = s._count.bookings >= s.quota || busy;
      const cat = getExamCategory(s.title || "");
      const key = `${cat}_${new Date(s.start_time).getTime()}`;
      const existing = slotMap.get(key);

      if (!existing) {
        slotMap.set(key, {
          id: s.id,
          title: sanitizeTitle(s.title || "Seleksi Santri Baru"),
          raw_title: s.title,
          category: cat,
          start_time: s.start_time,
          end_time: s.end_time,
          quota: s.quota,
          booked: busy ? s.quota : s._count.bookings,
          location: s.location,
          notes: s.notes,
          isFull,
        });
      } else {
        existing.quota += s.quota;
        existing.booked += busy ? s.quota : s._count.bookings;
        existing.isFull = existing.booked >= existing.quota;
        if (!isFull && existing.isFull) {
          existing.id = s.id;
        }
      }
    });

    const openSlots = Array.from(slotMap.values());

    // Calculate overall progress
    // Grup B: only count as completed when status is "completed", not just "scheduled"
    const totalTests = isSMA ? 7 : 6; // 3 Grup A + (3 or 4) Grup B
    const grupBCompleted = bookedJadwal.filter((j) => {
      const title = j.exam_session?.title || "";
      const hasScoreQuran = j.nilai_ujian?.some((n: any) => {
        const q = n.detail_quran as any;
        return n.nilai_tes_quran != null || !!(q && typeof q === "object" && (q.rekomendasi || q.nama_penguji));
      });
      const hasScoreSantri = j.nilai_ujian?.some((n: any) => {
        const w = n.detail_wawancara as any;
        return n.nilai_wawancara_santri != null || !!(w && typeof w === "object" && (w.rekomendasi || w.nama_penguji));
      });
      const hasScoreOrtu = j.nilai_ujian?.some((n: any) => {
        const c = n.detail_cawalsan as any;
        return n.nilai_wawancara_ortu != null || !!(c && typeof c === "object" && (c.rekomendasi || c.nama_penguji));
      });
      const hasScoreArab = j.nilai_ujian?.some((n: any) => {
        const a = (n as any).detail_arab as any;
        return (n as any).score_arab != null || !!(a && typeof a === "object" && (a.rekomendasi || a.nama_penguji));
      });

      if (title.includes("Qur'an") || title.includes("Quran")) {
        return hasScoreQuran || j.status_quran === "completed";
      } else if (
        title.includes("Orang Tua") ||
        title.includes("Ortu") ||
        title.includes("orang") ||
        title.includes("wali")
      ) {
        return hasScoreOrtu || j.status_ortu === "completed";
      } else if (title.includes("Arab") || title.includes("Lisan")) {
        return hasScoreArab || (j as any).status_arab === "completed";
      } else {
        // Seleksi Wawancara Calon Santri / Wawancara Calon Santri
        return hasScoreSantri || j.status_santri === "completed";
      }
    }).length;
    const completedTests =
      [hasAkademik, hasKepribadian, hasKesiapan].filter(Boolean).length +
      grupBCompleted;
    const progress = Math.round((completedTests / totalTests) * 100);

    return NextResponse.json({
      data: {
        isSMA,
        jenjang: pendaftar.jenjang,
        pendaftar_info: {
          id: pendaftar.id,
          nama_lengkap: pendaftar.nama_lengkap,
          no_hp: pendaftar.no_hp,
          no_hp_ayah: pendaftar.orang_tua?.no_hp_ayah || null,
          no_hp_ibu: pendaftar.orang_tua?.no_hp_ibu || null,
        },
        grupA,
        grupB: {
            hasSchedules: hasGrupBSessions,
            availableSlots: openSlots,
            booked },
        progress: {
          completed: completedTests,
          total: totalTests,
          percentage: Math.min(progress, 100) },
        condition: hasGrupBSessions ? "jadwal_tersedia" : "jadwal_belum" } });
  } catch (error: any) {
    console.error("GET undangan-seleksi error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
