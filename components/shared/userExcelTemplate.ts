import { loadSpreadsheet } from './excelExport';
import type { UserTarget } from './UserManagementSection';
import type { MajorRecord, OrganizationalUnitRecord, SectionRecord } from './api';

export type TemplateLang = 'en' | 'my';

export interface UserTemplateContext {
  majors: MajorRecord[];
  sections: SectionRecord[];
  units: OrganizationalUnitRecord[];
}

export interface UserSampleSpec {
  fileName: string;
  headers: string[];
  rows: string[][];
  notes: string[];
}

export function getUserSampleSpec(
  target: UserTarget,
  ctx: UserTemplateContext,
  lang: TemplateLang = 'en',
): UserSampleSpec {
  const isMy = lang === 'my';
  const firstMajor = ctx.majors[0]?.majorCode || 'CS';
  const secondMajor = ctx.majors[1]?.majorCode || firstMajor;
  const firstSection = ctx.sections[0]?.sectionName || 'A';
  const secondSection = ctx.sections[1]?.sectionName || firstSection;

  const academicUnits = ctx.units.filter((u) => u.unitType === 'ACADEMIC');
  const firstAcadUnit = academicUnits[0]?.unitCode || academicUnits[0]?.unitName || 'FCS';
  const secondAcadUnit = academicUnits[1]?.unitCode || academicUnits[1]?.unitName || firstAcadUnit;

  const findUnitCode = (code: string, hint: string, fallback: string) =>
    ctx.units.find((u) => u.unitCode?.toUpperCase() === code)?.unitCode ||
    ctx.units.find((u) => u.unitName?.toLowerCase().includes(hint))?.unitCode ||
    ctx.units.find((u) => u.unitName?.toLowerCase().includes(hint))?.unitName ||
    fallback;

  if (target === 'students') {
    const validMajors = ctx.majors.map((m) => m.majorCode).filter(Boolean).join(', ') || 'CS, CT';
    const validSections = ctx.sections.map((s) => s.sectionName).filter(Boolean).join(', ') || 'A, B';
    return {
      fileName: `sample-students-import-${lang}.xlsx`,
      headers: isMy
        ? [
            'ကျောင်းသားအမည်',
            'ခုံအမှတ်',
            'အီးမေးလ်',
            'စကားဝှက်',
            'အထူးပြုဘာသာ',
            'စာသင်နှစ်ဝက်',
            'အခန်း',
            'ကျား/မ',
            'ဖုန်းနံပါတ်',
            'ဝင်ခွင့်နှစ်',
            'လိပ်စာ',
          ]
        : [
            'Student Name',
            'Roll No',
            'Email',
            'Password',
            'Major',
            'Semester',
            'Section',
            'Gender',
            'Phone No',
            'Batch Year',
            'Address',
          ],
      rows: [
        [
          'Mg Aung Khant',
          'CS-1001',
          'aungkhant@ucstgo.edu.mm',
          'ucstgo@2026',
          firstMajor,
          '1',
          firstSection,
          isMy ? 'ကျား' : 'MALE',
          '09-790001111',
          '2026',
          'Taungoo',
        ],
        [
          'Ma Su Myat Noe',
          'CS-1002',
          'sumyatnoe@ucstgo.edu.mm',
          'ucstgo@2026',
          secondMajor,
          '1',
          secondSection,
          isMy ? 'မ' : 'FEMALE',
          '09-790002222',
          '2026',
          'Taungoo',
        ],
      ],
      notes: isMy
        ? [
            'မဖြစ်မနေဖြည့်ရမည့် ကော်လံများ: ကျောင်းသားအမည်၊ ခုံအမှတ်၊ အီးမေးလ်။',
            'စကားဝှက် မဖြည့်ပါက ပုံသေစကားဝှက် (ucstgo@2026) ကို အသုံးပြုပါမည်။',
            `အသုံးပြုနိုင်သော အထူးပြုဘာသာများ: ${validMajors}`,
            `အသုံးပြုနိုင်သော အခန်းများ: ${validSections}`,
            'စာသင်နှစ်ဝက်: 1, 2, 3, ... 8 စသည်ဖြင့် ဂဏန်းထည့်ပါ။',
            'ကျား/မ: ကျား သို့မဟုတ် မ (MALE / FEMALE လည်း လက်ခံသည်)။',
          ]
        : [
            'Required columns: Student Name, Roll No, Email.',
            'Password is optional — leave blank to use the default password (ucstgo@2026).',
            `Valid Majors: ${validMajors}`,
            `Valid Sections: ${validSections}`,
            'Semester: enter a number such as 1, 2, 3, ... 8.',
            'Gender: MALE or FEMALE (also accepts M / F / ကျား / မ).',
          ],
    };
  }

  if (target === 'lecturers') {
    const validDepts =
      academicUnits.map((u) => `${u.unitCode} (${u.unitName})`).join(', ') ||
      'FCS, FCST, FIS, FC';
    return {
      fileName: `sample-lecturers-import-${lang}.xlsx`,
      headers: isMy
        ? [
            'ဆရာအမည်',
            'အီးမေးလ်',
            'စကားဝှက်',
            'ဌာန',
            'ဌာနမှူး',
            'ဝန်ထမ်းအမှတ်',
            'ဖုန်းနံပါတ်',
            'စတင်ဝင်ရောက်သည့်နေ့',
            'လိပ်စာ',
          ]
        : [
            'Lecturer Name',
            'Email',
            'Password',
            'Department',
            'HOD',
            'Staff No',
            'Phone No',
            'Joined At',
            'Address',
          ],
      rows: [
        [
          'Dr. Kyaw Zin Htet',
          'kyawzinhtet@ucstgo.edu.mm',
          'ucstgo@2026',
          firstAcadUnit,
          'No',
          '',
          '09-791110001',
          '2026-06-01',
          'Taungoo',
        ],
        [
          'Daw Hnin Wai Lwin',
          'hninwailwin@ucstgo.edu.mm',
          'ucstgo@2026',
          secondAcadUnit,
          'Yes',
          '',
          '09-791110002',
          '2026-06-01',
          'Taungoo',
        ],
      ],
      notes: isMy
        ? [
            'မဖြစ်မနေဖြည့်ရမည့် ကော်လံများ: ဆရာအမည်၊ အီးမေးလ်၊ ဌာန။',
            'စကားဝှက် မဖြည့်ပါက ပုံသေစကားဝှက် (ucstgo@2026) ကို အသုံးပြုပါမည်။',
            'ဌာနမှူး (HOD): ဌာနမှူးဖြစ်ပါက "Yes"၊ မဟုတ်ပါက "No" ဟု ရေးပါ။',
            'ဝန်ထမ်းအမှတ် မဖြည့်ပါက အလိုအလျောက် (ဥပမာ STF0099) ထုတ်ပေးပါမည်။',
            `အသုံးပြုနိုင်သော ပညာရေးဌာနများ: ${validDepts}`,
          ]
        : [
            'Required columns: Lecturer Name, Email, Department.',
            'Password is optional — leave blank to use the default password (ucstgo@2026).',
            'HOD: enter Yes to assign Head of Department role, or No / leave blank.',
            'Staff No is optional — leave blank to auto-generate the next Staff No (e.g. STF0099).',
            `Valid Academic Departments: ${validDepts}`,
          ],
    };
  }

  const staffHeaders = isMy
    ? [
        'ဝန်ထမ်းအမည်',
        'အီးမေးလ်',
        'စကားဝှက်',
        'ဌာန',
        'ရာထူး',
        'ဝန်ထမ်းအမှတ်',
        'ဖုန်းနံပါတ်',
        'စတင်ဝင်ရောက်သည့်နေ့',
        'လိပ်စာ',
      ]
    : [
        'Staff Name',
        'Email',
        'Password',
        'Department',
        'Additional Position',
        'Staff No',
        'Phone No',
        'Joined At',
        'Address',
      ];

  if (target === 'student-affairs') {
    const defaultUnit = findUnitCode('STUDENT_AFFAIRS', 'student affair', 'STUDENT_AFFAIRS');
    return {
      fileName: `sample-student-affairs-import-${lang}.xlsx`,
      headers: staffHeaders,
      rows: [
        [
          'U Min Thu',
          'minthu.sa@ucstgo.edu.mm',
          'ucstgo@2026',
          defaultUnit,
          'SENIOR_CLERK',
          '',
          '09-792220001',
          '2026-06-01',
          'Taungoo',
        ],
        [
          'Daw Thin Zar',
          'thinzar.sa@ucstgo.edu.mm',
          'ucstgo@2026',
          defaultUnit,
          'JUNIOR_CLERK',
          '',
          '09-792220002',
          '2026-06-01',
          'Taungoo',
        ],
      ],
      notes: isMy
        ? [
            'မဖြစ်မနေဖြည့်ရမည့် ကော်လံများ: ဝန်ထမ်းအမည်၊ အီးမေးလ်။',
            'ဌာန မဖြည့်ပါက ကျောင်းသားရေးရာဌာန (Student Affairs) ကို အလိုအလျောက် သတ်မှတ်ပါမည်။',
            'စကားဝှက် မဖြည့်ပါက ပုံသေစကားဝှက် (ucstgo@2026) ကို အသုံးပြုပါမည်။',
            'ရာထူး (ရွေးချယ်နိုင်): HOD, SENIOR_CLERK, သို့မဟုတ် JUNIOR_CLERK။',
            'ဝန်ထမ်းအမှတ် မဖြည့်ပါက အလိုအလျောက် ထုတ်ပေးပါမည်။',
          ]
        : [
            'Required columns: Staff Name, Email.',
            'Department is optional — defaults automatically to Student Affairs Office.',
            'Password is optional — leave blank to use the default password (ucstgo@2026).',
            'Additional Position (optional): HOD, SENIOR_CLERK, or JUNIOR_CLERK.',
            'Staff No is optional — leave blank to auto-generate the next Staff No.',
          ],
    };
  }

  if (target === 'administrative-officers') {
    const defaultUnit = findUnitCode('ADMIN', 'admin', 'ADMIN');
    return {
      fileName: `sample-administrative-officers-import-${lang}.xlsx`,
      headers: staffHeaders,
      rows: [
        [
          'U Zaw Lin',
          'zawlin.admin@ucstgo.edu.mm',
          'ucstgo@2026',
          defaultUnit,
          'SENIOR_CLERK',
          '',
          '09-793330001',
          '2026-06-01',
          'Taungoo',
        ],
        [
          'Daw Aye Chan',
          'ayechan.admin@ucstgo.edu.mm',
          'ucstgo@2026',
          defaultUnit,
          'JUNIOR_CLERK',
          '',
          '09-793330002',
          '2026-06-01',
          'Taungoo',
        ],
      ],
      notes: isMy
        ? [
            'မဖြစ်မနေဖြည့်ရမည့် ကော်လံများ: ဝန်ထမ်းအမည်၊ အီးမေးလ်။',
            'ဌာန မဖြည့်ပါက စီမံခန့်ခွဲရေးဌာန (Admin) ကို အလိုအလျောက် သတ်မှတ်ပါမည်။',
            'စကားဝှက် မဖြည့်ပါက ပုံသေစကားဝှက် (ucstgo@2026) ကို အသုံးပြုပါမည်။',
            'ရာထူး (ရွေးချယ်နိုင်): HOD, SENIOR_CLERK, JUNIOR_CLERK, RECTOR, သို့မဟုတ် PRO_RECTOR။',
            'ဝန်ထမ်းအမှတ် မဖြည့်ပါက အလိုအလျောက် ထုတ်ပေးပါမည်။',
          ]
        : [
            'Required columns: Staff Name, Email.',
            'Department is optional — defaults automatically to Administration Office.',
            'Password is optional — leave blank to use the default password (ucstgo@2026).',
            'Additional Position (optional): HOD, SENIOR_CLERK, JUNIOR_CLERK, RECTOR, or PRO_RECTOR.',
            'Staff No is optional — leave blank to auto-generate the next Staff No.',
          ],
    };
  }

  const defaultUnit = findUnitCode('FINANCE', 'finance', 'FINANCE');
  return {
    fileName: `sample-${target}-import-${lang}.xlsx`,
    headers: staffHeaders,
    rows: [
      [
        'Daw Khin Mar',
        'khinmar.fin@ucstgo.edu.mm',
        'ucstgo@2026',
        defaultUnit,
        'SENIOR_CLERK',
        '',
        '09-794440001',
        '2026-06-01',
        'Taungoo',
      ],
      [
        'U Tun Naing',
        'tunnaing.fin@ucstgo.edu.mm',
        'ucstgo@2026',
        defaultUnit,
        'JUNIOR_CLERK',
        '',
        '09-794440002',
        '2026-06-01',
        'Taungoo',
      ],
    ],
    notes: isMy
      ? [
          'မဖြစ်မနေဖြည့်ရမည့် ကော်လံများ: ဝန်ထမ်းအမည်၊ အီးမေးလ်။',
          'ဌာန မဖြည့်ပါက ဘဏ္ဍာရေးဌာန (Finance) ကို အလိုအလျောက် သတ်မှတ်ပါမည်။',
          'စကားဝှက် မဖြည့်ပါက ပုံသေစကားဝှက် (ucstgo@2026) ကို အသုံးပြုပါမည်။',
          'ရာထူး (ရွေးချယ်နိုင်): HOD, SENIOR_CLERK, သို့မဟုတ် JUNIOR_CLERK။',
          'ဝန်ထမ်းအမှတ် မဖြည့်ပါက အလိုအလျောက် ထုတ်ပေးပါမည်။',
        ]
      : [
          'Required columns: Staff Name, Email.',
          'Department is optional — defaults automatically to Finance Office.',
          'Password is optional — leave blank to use the default password (ucstgo@2026).',
          'Additional Position (optional): HOD, SENIOR_CLERK, or JUNIOR_CLERK.',
          'Staff No is optional — leave blank to auto-generate the next Staff No.',
        ],
  };
}

export async function downloadUserSampleExcel(
  target: UserTarget,
  ctx: UserTemplateContext,
  lang: TemplateLang = 'en',
): Promise<void> {
  const XLSX = await loadSpreadsheet();
  const spec = getUserSampleSpec(target, ctx, lang);

  const aoa: string[][] = [spec.headers, ...spec.rows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);

  const headerStyle = {
    font: { bold: true, color: { rgb: 'FFFFFF' }, sz: 11 },
    fill: { fgColor: { rgb: '1E4E79' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: {
      top: { style: 'thin', color: { rgb: 'CBD5E1' } },
      bottom: { style: 'thin', color: { rgb: 'CBD5E1' } },
      left: { style: 'thin', color: { rgb: 'CBD5E1' } },
      right: { style: 'thin', color: { rgb: 'CBD5E1' } },
    },
  };
  const cellStyle = {
    font: { sz: 10 },
    alignment: { vertical: 'center' },
    border: {
      top: { style: 'thin', color: { rgb: 'E2E8F0' } },
      bottom: { style: 'thin', color: { rgb: 'E2E8F0' } },
      left: { style: 'thin', color: { rgb: 'E2E8F0' } },
      right: { style: 'thin', color: { rgb: 'E2E8F0' } },
    },
  };

  for (let c = 0; c < spec.headers.length; c++) {
    const hAddr = XLSX.utils.encode_cell({ r: 0, c });
    if (ws[hAddr]) ws[hAddr].s = headerStyle;
    for (let r = 1; r < aoa.length; r++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (ws[addr]) ws[addr].s = cellStyle;
    }
  }

  ws['!cols'] = spec.headers.map((h, idx) => {
    const maxLen = Math.max(
      h.length,
      ...spec.rows.map((r) => String(r[idx] ?? '').length),
    );
    return { wch: Math.min(Math.max(maxLen + 6, 14), 36) };
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sample');

  const instrRows: string[][] = [
    [lang === 'my' ? 'Excel ထည့်သွင်းခြင်း လမ်းညွှန်' : 'Import Instructions'],
    ...spec.notes.map((n) => [n]),
    [''],
    [
      lang === 'my'
        ? 'မှတ်ချက်: အင်္ဂလိပ်နှင့် မြန်မာ ကော်လံခေါင်းစဉ် နှစ်မျိုးလုံးကို စနစ်မှ လက်ခံပါသည်။'
        : 'Note: Both English and Burmese column headers are accepted.',
    ],
  ];
  const wsInstr = XLSX.utils.aoa_to_sheet(instrRows);
  if (wsInstr.A1) {
    wsInstr.A1.s = { font: { bold: true, sz: 12, color: { rgb: '1E4E79' } } };
  }
  wsInstr['!cols'] = [{ wch: 96 }];
  XLSX.utils.book_append_sheet(wb, wsInstr, 'Instructions');

  XLSX.writeFile(wb, spec.fileName);
}
