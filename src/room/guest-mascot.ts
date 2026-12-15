import { createHash } from 'node:crypto';

// Guest IDs stay in the append-only students array, even between lessons and reconnects.
const animals = [
  ['fox', 'лис', '#9c78ff'],
  ['panda', 'панда', '#129572'],
  ['penguin', 'пингвин', '#2375d8'],
  ['owl', 'сова', '#cb7715'],
  ['tiger', 'тигр', '#e85738'],
  ['koala', 'коала', '#596bb3'],
  ['bunny', 'зайка', '#df5084'],
  ['cat', 'кот', '#187e91'],
] as const;

const traits = [
  ['Яркий', 'Весёлый', 'Быстрый', 'Мудрый', 'Смелый', 'Сонный', 'Ловкий', 'Умный'],
  ['Яркая', 'Весёлая', 'Быстрая', 'Мудрая', 'Смелая', 'Сонная', 'Ловкая', 'Умная'],
];

export function guestMascot(room: { id: string; students: string[] }, id: string) {
  if (!/^i\d+$/.test(id)) return;
  const slot = room.students.filter(value => /^i\d+$/.test(value)).indexOf(id);
  if (slot < 0) return;
  const offset = createHash('sha256').update(room.id).digest()[0];
  const index = (slot + offset) % animals.length;
  const [animal, noun, base] = animals[index];
  const round = Math.floor(slot / animals.length);
  const feminine = ['panda', 'owl', 'koala'].includes(animal);
  const adjectives = traits[feminine ? 1 : 0];
  const adjective = adjectives[(index + round) % adjectives.length];
  const name = (index === 0 && round === 0 ? 'Фиолетовый' : adjective) + ' ' + noun;
  // Further groups use distinct colours while retaining the same illustration.
  const color = round === 0 ? base : extraColor(slot - animals.length);
  return { animal, color, name };
}

function extraColor(index: number) {
  const tones = ['#238059', '#bf454d', '#a36a18', '#1462aa', '#00878c', '#ce4278', '#53658c', '#c25520'];
  const shade = Math.floor(index / tones.length) * 5;
  return tones[index % tones.length].replace(/[a-f0-9]{2}/gi, pair =>
    Math.min(255, parseInt(pair, 16) + shade).toString(16).padStart(2, '0'));
}
