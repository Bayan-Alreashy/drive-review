// Dev-only fixtures for ?mock=1. Shapes follow docs/API.md. Demo content is user data (folder, video and
// people names, note text): like real Drive data it is never translated, so it stays Arabic in both
// interface languages. The English strings are kept for reference only.
import { getLang, t } from "../i18n.js";

const now = Math.floor(Date.now() / 1000);
/** Demo content is never translated. @param {string} ar @param {string} _en */
const tx = (ar, _en) => ar;
/** Interface wording (not user data) follows the interface language. */
const ui = (ar, en) => (getLang() === "ar" ? ar : en);

/** The demo company name. */
export const COMPANY = tx("شركة تجريبية", "Demo Company");

export const SERVICE_EMAIL = "drive-review@demo-project.iam.gserviceaccount.com";

export const USERS = {
  host: { id: "u_host_000000000000000", name: tx("سارة المضيفة", "Sara Host"), email: "host@example.com", picture: null, role: "host" },
  member: { id: "u_member_00000000000000", name: tx("خالد المراجع", "Khaled Reviewer"), email: "khaled@example.com", picture: null, role: "member" },
  other: { id: "u_other_000000000000000", name: tx("ليلى المونتيرة", "Layla Editor"), email: "layla@example.com", picture: null, role: "editor" },
};

export const TAGS = [
  { id: "tag_urgent_000000000000", name: tx("عاجل", "Urgent"), color: "red" },
  { id: "tag_audio_0000000000000", name: tx("صوت", "Audio"), color: "blue" },
  { id: "tag_color_0000000000000", name: tx("ألوان", "Colour"), color: "purple" },
  { id: "tag_text_00000000000000", name: tx("نصوص على الشاشة", "On-screen text"), color: "amber" },
  { id: "tag_cut_000000000000000", name: tx("قص", "Cut"), color: "teal" },
];

const tag = (id) => TAGS.find((x) => x.id === id);

export const FOLDER = {
  id: "1FolderDemoAbcdefghij",
  name: tx("حملة رمضان 2027 - النسخ النهائية", "Ramadan 2027 campaign - final cuts"),
  driveUrl: "https://drive.google.com/drive/folders/1FolderDemoAbcdefghij",
};

const v = (id, name, durationSec, daysAgo, hasThumbnail = true, addedDaysAgo = daysAgo) => ({
  id,
  name,
  mimeType: "video/mp4",
  durationSec,
  size: 48_000_000,
  modifiedTime: new Date((now - daysAgo * 86400) * 1000).toISOString(),
  createdTime: new Date((now - addedDaysAgo * 86400) * 1000).toISOString(),
  hasThumbnail,
  driveUrl: `https://drive.google.com/file/d/${id}/view`,
});

export const VIDEOS = [
  v("1VideoAlphaAbcdefghij", tx("إعلان رمضان - النسخة 3 (30 ثانية).mp4", "Ramadan ad - version 3 (30 s).mp4"), 31.5, 0, true, 20),
  v("1VideoBravoAbcdefghij", tx("مقابلة المدير التنفيذي - مونتاج أولي.mov", "CEO interview - first cut.mov"), 754, 1, true, 3),
  v("1VideoCharlieAbcdefgh", "Teaser_vertical_9x16_FINAL.mp4", 15, 2, true, 12),
  v("1VideoDeltaAbcdefghij", tx("فيديو تعريفي بالمنتج بدون صورة مصغرة.mp4", "Product intro without a thumbnail.mp4"), 183, 5, false, 30),
  v("1VideoEchoAbcdefghijk", tx("لقطات خلف الكواليس.mp4", "Behind the scenes.mp4"), null, 9, true, 9),
];

export const FOLDERS = { [FOLDER.id]: { ...FOLDER, videos: VIDEOS }, "1EmptyFolderAbcdefgh": { id: "1EmptyFolderAbcdefgh", name: tx("مجلد فارغ", "Empty folder"), driveUrl: "https://drive.google.com/drive/folders/1EmptyFolderAbcdefgh", videos: [] } };

const note = (id, videoId, at, author, body, status, tagIds, extra = {}) => ({
  id,
  videoId,
  at,
  kind: "text",
  body,
  status,
  author: { id: author.id, name: author.name },
  createdAt: now - Math.round(Math.random() * 86400 * 2),
  updatedAt: now - 3600,
  tags: tagIds.map(tag),
  audio: null,
  replies: [],
  ...extra,
});

/** A reply as stored by the mock server (permissions are added per request). */
const reply = (id, author, body, minutesAgo) => ({
  id,
  body,
  author: { id: author.id, name: author.name },
  createdAt: now - minutesAgo * 60,
  updatedAt: now - minutesAgo * 60,
});

const LOGO_NOTE = tx("الشعار يظهر متأخراً قليلاً، قدّمه نصف ثانية.", "The logo shows up a little late; bring it in half a second earlier.");

export function initialNotes() {
  const A = VIDEOS[0].id;
  const B = VIDEOS[1].id;
  return [
    note("n_000000000000000000001", A, 2.4, USERS.other, LOGO_NOTE, "open", ["tag_urgent_000000000000"], {
      replies: [reply("r_000000000000000000001", USERS.host, tx("موافقة، وقدّم معه الموسيقى أيضاً.", "Agreed, and bring the music in earlier too."), 90)],
    }),
    note("n_000000000000000000002", A, 7.9, USERS.host, tx("الموسيقى أعلى من صوت المعلّق هنا. خفّضها 3 ديسيبل.", "The music is louder than the voice-over here. Lower it by 3 dB."), "open", ["tag_audio_0000000000000"]),
    note("n_000000000000000000003", A, 12.2, USERS.member, tx("تصحيح الألوان ممتاز في هذه اللقطة 👌", "The colour grading is great in this shot 👌"), "done", ["tag_color_0000000000000"]),
    note("n_000000000000000000004", A, 18.6, USERS.member, tx("خطأ إملائي في النص: «مبارك» وليس «مبارق».", "Typo in the text: “Mubarak”, not “Mubarq”."), "open", ["tag_text_00000000000000", "tag_urgent_000000000000"], {
      replies: [
        reply("r_000000000000000000002", USERS.other, tx("صحّحته في النسخة القادمة.", "Fixed it in the next version."), 45),
        reply("r_000000000000000000003", USERS.member, tx("شكراً، وراجع الخط في آخر لقطة أيضاً.", "Thanks, and check the font in the last shot too."), 20),
      ],
    }),
    note("n_000000000000000000005", A, 24.0, USERS.other, null, "open", [], {
      kind: "audio",
      audio: { url: "/api/audio/n_000000000000000000005", mime: "audio/mp4", duration: 14.2, size: 58000, transcriptStatus: "done", transcript: tx("أقترح أن ننهي الإعلان على لقطة العائلة بدل لقطة المنتج، تكون أدفأ.", "I suggest we end the ad on the family shot instead of the product shot; it feels warmer.") },
    }),
    note("n_000000000000000000006", A, 27.3, USERS.host, tx("قص آخر ثانيتين.", "Cut the last two seconds."), "done", ["tag_cut_000000000000000"]),
    note("n_000000000000000000007", B, 65, USERS.other, tx("هنا صمت طويل، احذف 4 ثوانٍ.", "Long silence here, remove 4 seconds."), "done", ["tag_cut_000000000000000"]),
    note("n_000000000000000000008", B, 410.5, USERS.member, tx("اسم الضيف مكتوب بخط صغير جداً على الهاتف.", "The guest's name is too small on a phone."), "done", ["tag_text_00000000000000"]),
  ];
}

const FOLDER_B = { id: "1FolderTrailerAbcdefg", name: tx("إعلان المعرض - تيزر", "Expo ad - teaser") };
FOLDERS[FOLDER_B.id] = { ...FOLDER_B, driveUrl: `https://drive.google.com/drive/folders/${FOLDER_B.id}`, videos: [VIDEOS[2]] };

// The folder page lists subfolders (by name) and links back to a trusted parent.
const EMPTY = FOLDERS["1EmptyFolderAbcdefgh"];
FOLDERS[FOLDER.id].subfolders = [{ id: FOLDER_B.id, name: FOLDER_B.name }, { id: EMPTY.id, name: EMPTY.name }];
FOLDERS[FOLDER.id].parent = null;
for (const sub of [FOLDERS[FOLDER_B.id], EMPTY]) {
  sub.subfolders = [];
  sub.parent = { id: FOLDER.id, name: FOLDER.name };
}

/**
 * Notifications as GET /api/notifications returns them (text and url built by the server).
 * Reply rows carry no folder. notes_added / edits_done always carry a video; folderId is null and the url
 * a video link when the person is not staff for the folder (`staff = false`).
 */
/** The server's notification lines (src/notify/text.ts) for the demo rows. */
const LINES = {
  reply: [`{who} ردّ على ملاحظتك: "{snippet}"`, `{who} replied to your note: "{snippet}"`],
  replyShort: ["{who} ردّ على ملاحظتك", "{who} replied to your note"],
  notesAdded: [`أضاف {who} {count} على جلسة "{session}"`, `{who} added {count} to session "{session}"`],
  editsDone: [`أُنجزت التعديلات على جلسة "{session}"`, `Notes done on session "{session}"`],
};
/** Names, folder names and snippets sit in Unicode isolates (FSI … PDI), as the server writes them. */
const iso = (s) => `\u2068${s}\u2069`;
const ISOLATED = new Set(["session", "snippet"]);
const x = (k, p) => ui(...LINES[k]).replace(/\{(\w+)\}/g, (_, n) => (ISOLATED.has(n) ? iso(p[n]) : p[n]));

export function initialNotifications() {
  const n = (id, kind, folder, videoId, actors, count, minutesAgo, text, url, read = false, staff = true) => ({
    id,
    kind,
    folderId: kind === "reply" || !staff ? null : folder?.id ?? null,
    folderName: kind === "reply" ? null : folder?.name ?? null,
    videoId,
    actors,
    count,
    createdAt: now - minutesAgo * 60,
    readAt: read ? now - minutesAgo * 60 + 600 : null,
    text,
    url,
  });
  return [
    n("ntf_000000000000000000001", "reply", FOLDER, VIDEOS[0].id, [USERS.other.name], 1, 12, x("reply", { who: iso(USERS.other.name), snippet: LOGO_NOTE }), `/v/${VIDEOS[0].id}`),
    n("ntf_000000000000000000002", "notes_added", FOLDER, VIDEOS[0].id, [USERS.member.name], 4, 95, x("notesAdded", { who: iso(USERS.member.name), count: t("count.notes", { n: 4 }), session: FOLDER.name }), `/f/${FOLDER.id}/notes`),
    n("ntf_000000000000000000003", "notes_added", FOLDER_B, VIDEOS[2].id, [USERS.member.name, USERS.other.name], 11, 60 * 5 + 20, x("notesAdded", { who: ui(`${iso(USERS.member.name)} و${iso(USERS.other.name)}`, `${iso(USERS.member.name)} and ${iso(USERS.other.name)}`), count: t("count.notes", { n: 11 }), session: FOLDER_B.name }), `/f/${FOLDER_B.id}/notes`),
    n("ntf_000000000000000000004", "edits_done", FOLDER, VIDEOS[1].id, [], 1, 60 * 26, x("editsDone", { session: FOLDER.name }), `/v/${VIDEOS[1].id}`, true, false),
    n("ntf_000000000000000000005", "reply", FOLDER, VIDEOS[1].id, [USERS.host.name], 1, 60 * 50, x("replyShort", { who: iso(USERS.host.name) }), `/v/${VIDEOS[1].id}`, true),
    n("ntf_000000000000000000006", "edits_done", FOLDER_B, VIDEOS[2].id, [], 1, 60 * 24 * 9, x("editsDone", { session: FOLDER_B.name }), `/f/${FOLDER_B.id}/notes`, true),
  ];
}

/** /api/admin/settings in mock mode. */
export const ADMIN_SETTINGS = {
  companyName: COMPANY,
  serviceAccountEmail: SERVICE_EMAIL,
  oauthClientIdSet: true,
  transcriptionEnabled: true,
  notesVisibility: "editors",
  guestNameRequired: true,
  showCompanyName: true,
  autoDeleteEnabled: false,
  autoDeleteDays: 60,
  editors: ["layla@example.com"],
};
