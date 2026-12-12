// D106: "How to take" on the bill, in the language the customer reads. Same words as the shop app's content/dose-words.ts.
export const DOSE_FREQS = ['OD', 'BD', 'TDS', 'QDS', 'HS', 'SOS', 'STAT'] as const;
export const DOSE_MEALS = ['AC', 'PC'] as const;
export const DOSE_LANGS = ['en', 'hi', 'bn', 'ta', 'te'] as const;
export type DoseFreq = (typeof DOSE_FREQS)[number];
export type DoseMeal = (typeof DOSE_MEALS)[number];
export type DoseLang = (typeof DOSE_LANGS)[number];

interface Words {
  lead: string;
  freq: Record<DoseFreq, string>;
  meal: Record<DoseMeal, string>;
  slot: [string, string, string];
  days: (n: number) => string;
}

export const DOSE_WORDS: Record<DoseLang, Words> = {
  en: {
    lead: 'How to take',
    freq: { OD: 'Once a day', BD: 'Twice a day', TDS: '3 times a day', QDS: '4 times a day', HS: 'Once at bedtime', SOS: 'Only when needed', STAT: 'At once, right now' },
    meal: { AC: 'Before food', PC: 'After food' },
    slot: ['Morning', 'Afternoon', 'Night'],
    days: (n) => (n === 1 ? 'for 1 day' : `for ${String(n)} days`),
  },
  hi: {
    lead: 'कैसे लें',
    freq: { OD: 'दिन में एक बार', BD: 'दिन में दो बार', TDS: 'दिन में तीन बार', QDS: 'दिन में चार बार', HS: 'रात को सोते समय एक बार', SOS: 'ज़रूरत होने पर ही', STAT: 'अभी तुरंत' },
    meal: { AC: 'खाने से पहले', PC: 'खाने के बाद' },
    slot: ['सुबह', 'दोपहर', 'रात'],
    days: (n) => `${String(n)} दिन तक`,
  },
  bn: {
    lead: 'কীভাবে নেবেন',
    freq: { OD: 'দিনে একবার', BD: 'দিনে দুবার', TDS: 'দিনে তিনবার', QDS: 'দিনে চারবার', HS: 'রাতে শোয়ার আগে একবার', SOS: 'প্রয়োজন হলে', STAT: 'এখনই' },
    meal: { AC: 'খাবার আগে', PC: 'খাবার পরে' },
    slot: ['সকাল', 'দুপুর', 'রাত'],
    days: (n) => `${String(n)} দিন`,
  },
  ta: {
    lead: 'சாப்பிடும் முறை',
    freq: { OD: 'தினமும் ஒரு முறை', BD: 'தினமும் இரண்டு முறை', TDS: 'தினமும் மூன்று முறை', QDS: 'தினமும் நான்கு முறை', HS: 'இரவு தூங்கும் முன் ஒரு முறை', SOS: 'தேவைப்படும்போது மட்டும்', STAT: 'உடனே, இப்போதே' },
    meal: { AC: 'சாப்பாட்டுக்கு முன்', PC: 'சாப்பாட்டுக்குப் பின்' },
    slot: ['காலை', 'மதியம்', 'இரவு'],
    days: (n) => (n === 1 ? '1 நாள்' : `${String(n)} நாட்கள்`),
  },
  te: {
    lead: 'ఎలా వేసుకోవాలి',
    freq: { OD: 'రోజుకు ఒకసారి', BD: 'రోజుకు రెండుసార్లు', TDS: 'రోజుకు మూడుసార్లు', QDS: 'రోజుకు నాలుగుసార్లు', HS: 'రాత్రి పడుకునే ముందు ఒకసారి', SOS: 'అవసరమైనప్పుడు మాత్రమే', STAT: 'వెంటనే, ఇప్పుడే' },
    meal: { AC: 'భోజనానికి ముందు', PC: 'భోజనం తర్వాత' },
    slot: ['ఉదయం', 'మధ్యాహ్నం', 'రాత్రి'],
    days: (n) => (n === 1 ? '1 రోజు' : `${String(n)} రోజులు`),
  },
};
