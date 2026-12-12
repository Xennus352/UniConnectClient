export type LandingLang = 'en' | 'my';

export interface StoryBeat {
  id: string;
  sceneNumber: string;
  label: string;
  range: [number, number];
  holdRange?: [number, number];
  isTransition?: boolean;
  eyebrow?: Record<LandingLang, string>;
  heading?: Record<LandingLang, string>;
  mobileHeading?: Record<LandingLang, string>;
  body?: Record<LandingLang, string>;
  ctaLabel?: Record<LandingLang, string>;
  ctaHref?: string;
}

export interface SequenceVariantConfig {
  manifestUrl: string;
  posterUrl?: string;
  scrollTravelVh: number;
}

export const STORY_MEDIA_CONFIG: {
  enableExternalSequence: boolean;
  mobileBreakpointPx: number;
  desktop: SequenceVariantConfig;
  mobile: SequenceVariantConfig;
} = {
  enableExternalSequence: false,
  mobileBreakpointPx: 768,
  desktop: {
    manifestUrl: '/story/desktop/manifest.json',
    scrollTravelVh: 500,
  },
  mobile: {
    manifestUrl: '/story/mobile/manifest.json',
    scrollTravelVh: 390,
  },
};

export const STORY_BRAND = {
  name: 'UniConnect',
  institution: 'University of Computer Studies (Taungoo)',
  institutionMy: 'ကွန်ပျူတာတက္ကသိုလ် (တောင်ငူ)',
  shortInstitution: 'UCS (Taungoo)',
  crestPath: '/icon.png',
};

export const STORY_BEATS: StoryBeat[] = [
  {
    id: 'opening',
    sceneNumber: '01',
    label: 'Opening',
    range: [0.0, 0.22],
    holdRange: [0.0, 0.08],
    eyebrow: {
      en: 'Web-Based University Management & Communication System',
      my: 'တက္ကသိုလ် စီမံခန့်ခွဲမှုနှင့် ဆက်သွယ်ရေးစနစ်',
    },
    heading: {
      en: 'One connected campus.',
      my: 'တက္ကသိုလ်တစ်ခုလုံး တစ်နေရာတည်းတွင်။',
    },
    mobileHeading: {
      en: 'One connected campus.',
      my: 'တက္ကသိုလ်တစ်ခုလုံး တစ်နေရာတည်း။',
    },
    body: {
      en: 'Replace scattered Messenger, Telegram, and Viber chats with one unified platform for students, lecturers, department heads, and university administration.',
      my: 'ကျောင်းသားများ၊ ဆရာ/ဆရာမများ၊ ဌာနမှူးများနှင့် တက္ကသိုလ်အုပ်ချုပ်ရေးဝန်ထမ်းများအကြား ဆက်သွယ်ရေး၊ ပညာရေးနှင့် တက္ကသိုလ်လှုပ်ရှားမှုများကို တစ်နေရာတည်းတွင် စုစည်းစီမံခန့်ခွဲနိုင်သော စနစ်။',
    },
    ctaLabel: {
      en: 'Sign In to Portal',
      my: 'စနစ်အတွင်း ဝင်ရောက်ရန်',
    },
    ctaHref: '#signin',
  },
  {
    id: 'transition-1',
    sceneNumber: '02',
    label: 'Transition',
    range: [0.22, 0.39],
    isTransition: true,
  },
  {
    id: 'portals',
    sceneNumber: '03',
    label: 'Unified Platform',
    range: [0.39, 0.69],
    holdRange: [0.47, 0.62],
    eyebrow: {
      en: 'Academic · Real-Time Chat · Campus Life · RBAC',
      my: 'ပညာရေး · ဆက်သွယ်ရေး · လှုပ်ရှားမှု · RBAC လုံခြုံရေး',
    },
    heading: {
      en: 'Every workflow, synchronized in real time.',
      my: 'ပညာရေးနှင့် ဆက်သွယ်ရေး အားလုံးကို အချိန်နှင့်တစ်ပြေးညီ။',
    },
    mobileHeading: {
      en: 'Every workflow, synchronized.',
      my: 'အချိန်နှင့်တစ်ပြေးညီ စီမံခန့်ခွဲမှု။',
    },
    body: {
      en: 'Conflict-free automatic timetables, live digital roll call, private batch exam results, and role-authorized broadcasts — all secured by Role-Based Access Control.',
      my: 'အလိုအလျောက် အချိန်ဇယားရေးဆွဲခြင်း၊ Live Roll Call တက်ရောက်မှုမှတ်တမ်း၊ ကိုယ်ပိုင်စာမေးပွဲရလဒ် ဖြန့်ဝေခြင်းနှင့် Batch အလိုက် တရားဝင်ကြေညာချက်များ။',
    },
  },
  {
    id: 'transition-2',
    sceneNumber: '04',
    label: 'Transition',
    range: [0.69, 0.84],
    isTransition: true,
  },
  {
    id: 'resolution',
    sceneNumber: '05',
    label: 'Resolution',
    range: [0.84, 1.0],
    holdRange: [0.90, 1.0],
    eyebrow: {
      en: 'Role-Based Access Control (RBAC)',
      my: 'ရာထူးနှင့် တာဝန်အလိုက် ခွင့်ပြုချက်စနစ်',
    },
    heading: {
      en: 'Enter your workspace.',
      my: 'သင့် Portal သို့ ဝင်ရောက်ပါ။',
    },
    mobileHeading: {
      en: 'Enter your workspace.',
      my: 'သင့် Portal သို့ ဝင်ရောက်ပါ။',
    },
    body: {
      en: 'Sign in with your university credentials to open your authorized Student, Lecturer, Student Affairs, or Administration portal.',
      my: 'သင်၏ တက္ကသိုလ်အကောင့်ဖြင့် ဝင်ရောက်ပြီး သက်ဆိုင်ရာ ခွင့်ပြုချက်အလိုက် လုပ်ဆောင်ချက်များကို စတင်အသုံးပြုပါ။',
    },
    ctaLabel: {
      en: 'Go to Sign In',
      my: 'Sign In ပြုလုပ်ရန်',
    },
    ctaHref: '#signin',
  },
];

export const PROBLEM_VS_SOLUTION = {
  eyebrow: {
    en: 'Why UniConnect',
    my: 'ဘာကြောင့် UniConnect လိုအပ်သလဲ',
  },
  title: {
    en: 'End fragmented campus communication.',
    my: 'ပြင်ပအက်ပလီကေးရှင်းများပေါ် မှီခိုမှုကို အဆုံးသတ်ပါ။',
  },
  subtitle: {
    en: 'Today, universities juggle Facebook Messenger, Telegram, and Viber—scattering official notices and academic records across unverified channels.',
    my: 'ယနေ့ခေတ်တွင် Facebook Messenger၊ Telegram၊ Viber ကဲ့သို့သော ပြင်ပအက်ပလီကေးရှင်းများကို အသုံးပြုနေရသဖြင့် ဖြစ်ပေါ်သော ပြဿနာများကို UniConnect ဖြင့် ဖြေရှင်းထားပါသည်။',
  },
  beforeTitle: {
    en: 'Before · External Chat Apps',
    my: 'ယခင် · ပြင်ပအက်ပလီကေးရှင်းများ',
  },
  beforeItems: {
    en: [
      'University notices scattered across Messenger, Telegram, and Viber groups',
      'Students miss critical official announcements buried in informal chats',
      'Difficulty reaching lecturers and department offices through verified channels',
      'Manual, error-prone timetable, attendance, and exam result handling',
    ],
    my: [
      'တက္ကသိုလ်သတင်းအချက်အလက်များ Messenger၊ Telegram၊ Viber တို့တွင် ပြန့်ကျဲနေခြင်း',
      'အရေးကြီးသော တရားဝင်ကြေညာချက်များကို ကျောင်းသားများ မသိရှိလိုက်ခြင်း',
      'ကျောင်းသားများနှင့် ဆရာ၊ ဆရာမများအကြား တရားဝင်ဆက်သွယ်ရန် အခက်အခဲရှိခြင်း',
      'ပညာရေးဆိုင်ရာ အချက်အလက်များကို စနစ်တကျ စီမံခန့်ခွဲရန် ခက်ခဲခြင်း',
    ],
  },
  afterTitle: {
    en: 'With UniConnect · Unified Campus OS',
    my: 'UniConnect ဖြင့် · တစ်ခုတည်းသော စနစ်',
  },
  afterItems: {
    en: [
      'Single verified university platform for communication, academics, and campus life',
      'Role-authorized official announcements & one-click batch-wise distribution',
      'Automatic conflict-free timetables, live digital roll call, and private exam results',
      'Strict Role-Based Access Control (RBAC) protecting every user and record',
    ],
    my: [
      'ဆက်သွယ်ရေး၊ ပညာရေးနှင့် တက္ကသိုလ်လှုပ်ရှားမှုအားလုံးကို တစ်နေရာတည်းတွင် စုစည်းပေးခြင်း',
      'တာဝန်ရှိသူများက သက်ဆိုင်ရာ Batch အလိုက် ကြေညာချက်များကို တစ်ကြိမ်တည်း ပေးပို့နိုင်ခြင်း',
      'အလိုအလျောက် အချိန်ဇယား၊ Live Roll Call နှင့် ကိုယ်ပိုင်စာမေးပွဲရလဒ် ဖြန့်ဝေမှုစနစ်',
      'RBAC စနစ်ဖြင့် အသုံးပြုသူတစ်ဦးချင်းစီ၏ လုံခြုံရေးနှင့် ခွင့်ပြုချက်များကို ထိန်းသိမ်းထားခြင်း',
    ],
  },
};

export interface PillarDetail {
  id: 'academic' | 'communication' | 'campus' | 'admin';
  number: string;
  label: Record<LandingLang, string>;
  headline: Record<LandingLang, string>;
  summary: Record<LandingLang, string>;
  features: {
    title: Record<LandingLang, string>;
    description: Record<LandingLang, string>;
    highlight: Record<LandingLang, string>;
  }[];
}

export const SYSTEM_PILLARS: PillarDetail[] = [
  {
    id: 'academic',
    number: '01',
    label: {
      en: 'Academic Management',
      my: 'ပညာရေးဆိုင်ရာ စီမံခန့်ခွဲမှု',
    },
    headline: {
      en: 'Automated timetables, live attendance, and private exam results.',
      my: 'အလိုအလျောက် အချိန်ဇယား၊ Live Roll Call နှင့် လုံခြုံသော စာမေးပွဲရလဒ် ဖြန့်ဝေမှု။',
    },
    summary: {
      en: 'Streamline core academic operations across every academic year, semester, section, lecturer, and computer lab.',
      my: 'ကျောင်းသားများ၏ ပညာရေးလုပ်ငန်းများကို ပိုမိုလွယ်ကူတိကျစေရန် အလိုအလျောက် အချိန်ဇယားရေးဆွဲခြင်း၊ နေ့စဉ်တက်ရောက်မှု မှတ်တမ်းတင်ခြင်းနှင့် စာမေးပွဲရလဒ်များ ဖြန့်ဝေခြင်းတို့ ပါဝင်သည်။',
    },
    features: [
      {
        title: {
          en: 'Automatic Timetable Generation',
          my: 'အလိုအလျောက် အချိန်ဇယားရေးဆွဲခြင်း (Automatic Timetable Generation)',
        },
        description: {
          en: 'Generates schedules automatically by Academic Year, Semester, Course, Section, Lecturer, and Lab slots—eliminating clashes between sections, lecturers, and labs.',
          my: 'သက်ဆိုင်ရာ ပညာသင်နှစ်၊ Semester၊ ဘာသာရပ်၊ အတန်းခွဲ၊ ကထိကနှင့် Lab အချိန်များအပေါ် အခြေခံ၍ အချိန်တိုက်ဆိုင်မှု မဖြစ်စေရန် စစ်ဆေးပြီး အလိုအလျောက် ရေးဆွဲပေးနိုင်သည်။',
        },
        highlight: { en: 'Zero Clash Engine', my: 'အချိန်တိုက်ဆိုင်မှု မရှိ' },
      },
      {
        title: {
          en: 'Digital Attendance Management',
          my: 'ဒစ်ဂျစ်တယ် တက်ရောက်မှုစနစ် (Live Roll Call)',
        },
        description: {
          en: 'Lecturers record daily attendance via Live Roll Call. Records persist in the database and automatically compute monthly attendance percentages.',
          my: 'ကထိကများသည် သင်ကြားပို့ချသည့်နေ့တိုင်း Live Roll Call ဖြင့် မှတ်တမ်းတင်နိုင်ပြီး Database တွင် သိမ်းဆည်းကာ လစဉ်တက်ရောက်မှု ရာခိုင်နှုန်းကို အလိုအလျောက် တွက်ချက်ပေးသည်။',
        },
        highlight: { en: 'Auto Monthly %', my: 'လစဉ် % အလိုအလျောက်တွက်' },
      },
      {
        title: {
          en: 'Examination Result Distribution',
          my: 'စာမေးပွဲရလဒ် ဖြန့်ဝေခြင်း (Batch-Wise Private Delivery)',
        },
        description: {
          en: 'Select a student batch (e.g., Fourth Year) and click Send Results—each student privately receives only their own result with zero cross-student visibility.',
          my: 'ပညာသင်နှစ်အလိုက် Batch (ဥပမာ - Fourth Year) ကို ရွေးချယ်ပြီး Send Results နှိပ်လိုက်ပါက ကျောင်းသားတစ်ဦးချင်းစီ၏ ကိုယ်ပိုင်ရလဒ်ကို သက်ဆိုင်ရာကျောင်းသားထံသို့သာ လုံခြုံစွာ ပေးပို့ပေးသည်။',
        },
        highlight: { en: 'Private Per-Student', my: 'ကိုယ်ပိုင်လုံခြုံရေး' },
      },
    ],
  },
  {
    id: 'communication',
    number: '02',
    label: {
      en: 'Communication System',
      my: 'ဆက်သွယ်ရေးစနစ်',
    },
    headline: {
      en: 'Instant authorized messaging and targeted batch broadcasts.',
      my: 'အချိန်နှင့်တစ်ပြေးညီ ဆက်သွယ်ရေးနှင့် Batch အလိုက် ကြေညာချက်ပေးပို့မှု။',
    },
    summary: {
      en: 'Fast, structured, and verifiable communication across students, lecturers, and university offices.',
      my: 'တက္ကသိုလ်အတွင်းရှိ အသုံးပြုသူများအချင်းချင်း လွယ်ကူလျင်မြန်စွာ ဆက်သွယ်နိုင်ရန် Chat Box နှင့် Message Distribution စနစ်များကို ပံ့ပိုးပေးသည်။',
    },
    features: [
      {
        title: {
          en: 'Real-Time Chat Box',
          my: 'Real-Time Chat Box',
        },
        description: {
          en: 'Students, lecturers, and university staff communicate instantaneously in authorized conversations powered by live Socket.IO.',
          my: 'ကျောင်းသားများ၊ ကထိကများနှင့် တက္ကသိုလ်ဝန်ထမ်းများသည် ခွင့်ပြုထားသော အခြေအနေများအတွင်း အချိန်နှင့်တစ်ပြေးညီ စာတိုပေးပို့ ဆက်သွယ်နိုင်သည်။',
        },
        highlight: { en: 'Live Socket.IO', my: 'အချိန်နှင့်တစ်ပြေးညီ' },
      },
      {
        title: {
          en: 'Batch-Wise Message Distribution',
          my: 'Batch အလိုက် မက်ဆေ့ချ်ဖြန့်ဝေခြင်း',
        },
        description: {
          en: 'Authorized officers select a specific academic year or student batch (e.g., all Third Year students) and deliver announcements simultaneously in one action.',
          my: 'သတ်မှတ်ထားသော ပညာသင်နှစ် သို့မဟုတ် ကျောင်းသားအုပ်စု (ဥပမာ - Third Year ကျောင်းသားအားလုံး) ထံသို့ ကြေညာချက်တစ်ခုကို တစ်ကြိမ်တည်း ပေးပို့နိုင်သည်။',
        },
        highlight: { en: 'One-Click Batch', my: 'တစ်ကြိမ်တည်း ပေးပို့' },
      },
      {
        title: {
          en: 'Official Announcements',
          my: 'တရားဝင်ကြေညာချက်များ (Official Announcements)',
        },
        description: {
          en: 'Only role-authorized personnel can publish official university notices, ensuring students always read trusted, relevant updates.',
          my: 'သက်ဆိုင်ရာ ရာထူးနှင့် တာဝန်အလိုက် ခွင့်ပြုထားသူများကသာ တရားဝင်ကြေညာချက်များ တင်နိုင်ပြီး ကျောင်းသားများက အလွယ်တကူ ဖတ်ရှုနိုင်သည်။',
        },
        highlight: { en: 'Verified Authority', my: 'တရားဝင် အတည်ပြုပြီး' },
      },
    ],
  },
  {
    id: 'campus',
    number: '03',
    label: {
      en: 'Campus Activities & Social',
      my: 'တက္ကသိုလ်လှုပ်ရှားမှုနှင့် လူမှုဆက်ဆံရေး',
    },
    headline: {
      en: 'A vibrant, moderated campus community beyond the classroom.',
      my: 'ပညာရေးသာမက တက္ကသိုလ်လှုပ်ရှားမှုနှင့် လူမှုဆက်ဆံရေး ပတ်ဝန်းကျင်။',
    },
    summary: {
      en: 'Connect students through official university activities, direct event registration, Lost & Found, and interactive posts.',
      my: 'ကျောင်းသားများအကြား လူမှုဆက်ဆံရေးနှင့် တက္ကသိုလ်လှုပ်ရှားမှုများတွင် ပါဝင်နိုင်ရန် အထောက်အကူပြုသည်။',
    },
    features: [
      {
        title: {
          en: 'University Activities & Upcoming Events',
          my: 'တက္ကသိုလ်လှုပ်ရှားမှုများနှင့် ကျင်းပမည့်ပွဲများ',
        },
        description: {
          en: 'Published exclusively by the Student Affairs Office. Students browse details and schedules and register directly inside UniConnect.',
          my: 'Student Affairs Office မှ တရားဝင် ကြေညာသော လှုပ်ရှားမှုများနှင့် ပွဲအစီအစဉ်များကို ကြည့်ရှုပြီး System မှတစ်ဆင့် တိုက်ရိုက် စာရင်းပေးသွင်းနိုင်သည်။',
        },
        highlight: { en: 'Direct Registration', my: 'တိုက်ရိုက် စာရင်းသွင်း' },
      },
      {
        title: {
          en: 'Lost and Found',
          my: 'ပျောက်ဆုံး/တွေ့ရှိ ပစ္စည်းများ (Lost & Found)',
        },
        description: {
          en: 'Post lost or found campus items so peers can Like, Comment, and Share to quickly reunite items with their rightful owners.',
          my: 'ပျောက်ဆုံး သို့မဟုတ် တွေ့ရှိထားသော ပစ္စည်းများကို Post တင်နိုင်ပြီး Like၊ Comment၊ Share လုပ်ကာ ပိုင်ရှင်ထံ ပြန်လည်ရောက်ရှိရန် ကူညီနိုင်သည်။',
        },
        highlight: { en: 'Community Recovery', my: 'အချင်းချင်း ကူညီ' },
      },
      {
        title: {
          en: 'Moderated Social Interaction',
          my: 'လူမှုဆက်ဆံရေး (Social Interaction)',
        },
        description: {
          en: 'Engage across authorized campus posts with Like, Comment, and Share while keeping the campus feed safe and academic-friendly.',
          my: 'ခွင့်ပြုထားသော Post များတွင် Like၊ Comment နှင့် Share လုပ်ဆောင်ချက်များဖြင့် အပြန်အလှန် ဆက်သွယ်နိုင်သည်။',
        },
        highlight: { en: 'Like · Comment · Share', my: 'အပြန်အလှန် ဆက်သွယ်' },
      },
    ],
  },
  {
    id: 'admin',
    number: '04',
    label: {
      en: 'User & System Admin',
      my: 'အသုံးပြုသူနှင့် စနစ်စီမံခန့်ခွဲမှု',
    },
    headline: {
      en: 'Structured governance aligned with university hierarchy.',
      my: 'တက္ကသိုလ်ဖွဲ့စည်းပုံနှင့် ကိုက်ညီသော စနစ်တကျ စီမံခန့်ခွဲမှု။',
    },
    summary: {
      en: 'Full administrative control over accounts, permissions, departments, official publishing rights, and system security.',
      my: 'တက္ကသိုလ်၏ ဖွဲ့စည်းပုံနှင့် အသုံးပြုသူများ၏ တာဝန်များအလိုက် စနစ်ကို စနစ်တကျ စီမံခန့်ခွဲနိုင်ရန် လုပ်ဆောင်ချက်များ ပါဝင်သည်။',
    },
    features: [
      {
        title: {
          en: 'Account Approval & RBAC Permissions',
          my: 'အကောင့်အတည်ပြုခြင်းနှင့် Role/Permission သတ်မှတ်ခြင်း',
        },
        description: {
          en: 'Manage and approve university accounts while assigning precise role-based access permissions to every user.',
          my: 'အသုံးပြုသူအကောင့်များကို စီမံခန့်ခွဲအတည်ပြုခြင်းနှင့် တစ်ဦးချင်းစီ၏ Role နှင့် Access Permission များ သတ်မှတ်ခြင်း။',
        },
        highlight: { en: 'Strict RBAC', my: 'တိကျသော ခွင့်ပြုချက်' },
      },
      {
        title: {
          en: 'Department & Organizational Structure',
          my: 'ဌာနနှင့် တက္ကသိုလ်ဖွဲ့စည်းပုံ စီမံခန့်ခွဲမှု',
        },
        description: {
          en: 'Model faculties, departments, majors, rooms, and official publishing authority according to university rank.',
          my: 'Department နှင့် University Organizational Structure များ စီမံခန့်ခွဲခြင်းနှင့် ရာထူးအလိုက် တရားဝင်ကြေညာခွင့် သတ်မှတ်ခြင်း။',
        },
        highlight: { en: 'Org Hierarchy', my: 'ဖွဲ့စည်းပုံစနစ်' },
      },
      {
        title: {
          en: 'Security & Database Operations',
          my: 'စနစ်လုံခြုံရေးနှင့် Database ထိန်းသိမ်းမှု',
        },
        description: {
          en: 'Maintain database integrity, session security, fail-closed guards, and reliable background timetable workers.',
          my: 'စနစ်၏ လုံခြုံရေး၊ Database နှင့် အခြားစနစ်ပိုင်းဆိုင်ရာ လုပ်ငန်းများကို စဉ်ဆက်မပြတ် ထိန်းသိမ်းခြင်း။',
        },
        highlight: { en: 'Enterprise Guard', my: 'လုံခြုံရေး ထိန်းသိမ်း' },
      },
    ],
  },
];

export const RBAC_ROLES = [
  {
    en: 'Student',
    my: 'ကျောင်းသား',
    scope: { en: 'Timetable, private results, attendance, events, feed & chat', my: 'အချိန်ဇယား၊ ကိုယ်ပိုင်ရလဒ်၊ တက်ရောက်မှု၊ ပွဲစာရင်းသွင်းမှုနှင့် Chat' },
  },
  {
    en: 'Lecturer',
    my: 'ကထိက',
    scope: { en: 'Live Roll Call, courses, lab schedules & student messaging', my: 'Live Roll Call၊ ဘာသာရပ်များ၊ Lab အချိန်ဇယားနှင့် ဆက်သွယ်ရေး' },
  },
  {
    en: 'Head of Department',
    my: 'ဌာနမှူး',
    scope: { en: 'Department courses, lecturer workloads & timetable oversight', my: 'ဌာနဆိုင်ရာ ဘာသာရပ်များ၊ ကထိကတာဝန်နှင့် အချိန်ဇယားကြီးကြပ်မှု' },
  },
  {
    en: 'Student Affairs Officer',
    my: 'ကျောင်းသားရေးရာတာဝန်ခံ',
    scope: { en: 'Official activities, upcoming events, moderation & batch notices', my: 'တရားဝင်လှုပ်ရှားမှုများ၊ ပွဲကြေညာချက်များနှင့် ကျောင်းသားရေးရာစီမံမှု' },
  },
  {
    en: 'Rector / Pro-Rector',
    my: 'ပါမောက္ခချုပ် / ဒု-ပါမောက္ခချုပ်',
    scope: { en: 'Executive campus oversight & official university directives', my: 'တက္ကသိုလ်တစ်ခုလုံး ကြီးကြပ်မှုနှင့် တရားဝင်ညွှန်ကြားချက်များ' },
  },
  {
    en: 'System Administrator',
    my: 'System Administrator',
    scope: { en: 'Users, RBAC permissions, org structure, solver & DB security', my: 'အသုံးပြုသူအကောင့်၊ RBAC ခွင့်ပြုချက်၊ ဖွဲ့စည်းပုံနှင့် စနစ်လုံခြုံရေး' },
  },
];

export const MISSION_STATEMENT = {
  eyebrow: {
    en: 'Core Purpose',
    my: 'UniConnect ၏ အဓိကရည်ရွယ်ချက်',
  },
  quote: {
    en: 'Modernizing daily university operations digitally—reducing reliance on scattered external apps to create a more organized, secure, and connected campus.',
    my: 'ပြင်ပအက်ပလီကေးရှင်းများအပေါ် မှီခိုနေရမှုကို လျှော့ချပြီး တက္ကသိုလ်၏ နေ့စဉ်လုပ်ငန်းဆောင်တာများကို ဒစ်ဂျစ်တယ်စနစ်ဖြင့် ခေတ်မီတိုးတက်စေကာ ပိုမိုစနစ်ကျသော၊ လုံခြုံသော၊ ထိရောက်သော တက္ကသိုလ်ပတ်ဝန်းကျင်တစ်ခု ဖန်တီးပေးရန်။',
  },
};
