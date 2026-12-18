"""
v0.3.9.Test-7: finds "rival" words for each word in the curriculum: real English words that differ
by one sound that Japanese learners often mix up (rice / lice, best / vest, sink / think, ...).

Vosk can only answer with words it has been given. Given only "rice", it hears "lice" as "rice".
Given "rice" and "lice", it has to choose, so the L/R difference is checked.

Rivals that sound the same ("bore", "boar", "bohr") are cut down to the most common spelling, so
the log shows an everyday word.

Needs: the CMU pronouncing dictionary and word frequencies (pip install cmudict wordfreq), and the
Vosk model folder.
Usage: python3 -I scripts/make-rivals.py <vosk model dir> data/baro_curriculum.json data/minimal_pairs.json
"""
import json, re, struct, sys
import cmudict
from wordfreq import zipf_frequency

# Sound pairs (ARPAbet) that Japanese learners of English often mix up.
PAIRS = [
    ('L', 'R'),            # rice / lice
    ('B', 'V'),            # best / vest
    ('S', 'TH'),           # sink / think
    ('Z', 'DH'),           # zen / then
    ('T', 'TH'),           # tree / three
    ('D', 'DH'),           # day / they
    ('F', 'HH'),           # food / hood
    ('S', 'SH'),           # seat / sheet
    ('Z', 'JH'),           # zoo / Jew
    ('IY', 'IH'),          # sheep / ship
    ('AE', 'AH'),          # cat / cut
    ('AE', 'AA'),          # cat / cot
    ('AH', 'AA'),          # cut / cot
    ('UW', 'UH'),          # pool / pull
]
# Never offered as a rival: the word would show on a child's card if Vosk picked it.
RUDE = {'shit', 'fuck', 'fucking', 'bitch', 'piss', 'cock', 'dick', 'ass', 'arse', 'crap', 'damn', 'hell',
        'sex', 'sexy', 'tit', 'tits', 'cunt', 'fag', 'slut', 'whore', 'bastard', 'porn', 'nude', 'nigger',
        'pussy', 'butt', 'poo', 'poop', 'pee', 'wank', 'twat', 'bollocks', 'bum', 'kill', 'dead', 'die', 'drug', 'drugs'}

SWAP = {}
for a, b in PAIRS:
    SWAP.setdefault(a, set()).add(b)
    SWAP.setdefault(b, set()).add(a)


def vosk_words(model_dir):
    """The word list stored inside the model's Gr.fst (an OpenFst symbol table)."""
    data = open(f'{model_dir}/graph/Gr.fst', 'rb').read()
    p = data.find(b't\xfb\xb2~') + 4
    n = struct.unpack_from('<i', data, p)[0]; p += 4 + n
    _, size = struct.unpack_from('<qq', data, p); p += 16
    words = set()
    for _ in range(size):
        n = struct.unpack_from('<i', data, p)[0]; p += 4
        words.add(data[p:p + n].decode('utf8', 'replace')); p += n + 8
    return words


def main(model_dir, curriculum, out):
    vocab = vosk_words(model_dir)
    cmu = cmudict.dict()
    bare = lambda pron: tuple(re.sub(r'\d', '', ph) for ph in pron)
    by_sound = {}
    for w, prons in cmu.items():
        if w in vocab and w not in RUDE and re.fullmatch(r"[a-z']+", w):
            for pr in prons:
                by_sound.setdefault(bare(pr), set()).add(w)

    tokens = set()
    text = json.dumps(json.load(open(curriculum)), ensure_ascii=False)
    for m in re.finditer(r'"(?:word|tolerances)":\s*("(?:[^"\\]|\\.)*"|\[[^\]]*\])', text):
        val = json.loads(m.group(1))
        for item in (val if isinstance(val, list) else [val]):
            for t in re.findall(r"[a-z']+", item.lower()):
                tokens.add(t)

    rivals = {}
    for t in sorted(tokens):
        if t not in cmu:
            continue
        own = {bare(p) for p in cmu[t]}
        found = set()
        for pr in own:
            for i, ph in enumerate(pr):
                for other in SWAP.get(ph, ()):
                    alt = pr[:i] + (other,) + pr[i + 1:]
                    if alt in own:
                        continue
                    found |= by_sound.get(alt, set())
        # never a homophone of the word itself
        found = {w for w in found if not ({bare(p) for p in cmu[w]} & own)}
        # one spelling per sound: the most common one
        best = {}
        for w in found:
            key = min(bare(p) for p in cmu[w])
            if key not in best or zipf_frequency(w, 'en') > zipf_frequency(best[key], 'en'):
                best[key] = w
        if best:
            rivals[t] = sorted(best.values())
    json.dump(rivals, open(out, 'w'), indent=0, sort_keys=True)
    print(f'{len(tokens)} curriculum words, {len(rivals)} have rivals, {sum(map(len, rivals.values()))} rivals in all')


if __name__ == '__main__':
    main(*sys.argv[1:4])
