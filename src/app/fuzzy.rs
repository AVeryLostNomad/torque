//! Model search, ranked the way omp ranks it: separators never matter
//! (`opus 5-5` finds `claude-opus-5.5` on every provider that sells it), every
//! word of the query must match, and tighter matches sort first.

pub struct Query {
    tokens: Vec<String>,
    phrase: String,
    compact: String,
}

/// Lowercase words split at every non-alphanumeric run and camelCase hump.
fn words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut lower = false;
    for c in text.chars() {
        if !c.is_alphanumeric() || lower && c.is_uppercase() {
            if !word.is_empty() {
                words.push(std::mem::take(&mut word));
            }
        }
        lower = c.is_lowercase();
        if c.is_alphanumeric() {
            word.extend(c.to_lowercase());
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

pub fn query(text: &str) -> Query {
    let tokens = words(text);
    Query {
        phrase: tokens.join(" "),
        compact: tokens.concat(),
        tokens,
    }
}

impl Query {
    pub fn is_empty(&self) -> bool {
        self.tokens.is_empty()
    }
    /// 0: the query is the id. 1: the id contains it. 2: looser matches.
    pub fn tier(&self, id: &str) -> u8 {
        let id = words(id).concat();
        if id == self.compact {
            0
        } else if id.contains(&self.compact) {
            1
        } else {
            2
        }
    }
    /// Lower is better. `None` when any word of the query has no match.
    pub fn score(&self, text: &str) -> Option<f32> {
        let words = words(text);
        let phrase = words.join(" ");
        let compact = words.concat();
        let mut starts = Vec::with_capacity(words.len());
        let mut offset = 0;
        for word in &words {
            starts.push(offset);
            offset += word.len();
        }
        let at_start = |needle: &str| {
            starts
                .iter()
                .copied()
                .find(|&start| compact[start..].starts_with(needle))
        };
        let mut total = 0.;
        if let Some(index) = phrase
            .match_indices(&self.phrase)
            .map(|(index, _)| index)
            .find(|&index| index == 0 || phrase.as_bytes()[index - 1] == b' ')
        {
            total += index as f32 * 0.01 - 1000.;
        }
        if let Some(index) = at_start(&self.compact) {
            total += index as f32 * 0.01 - 1200.;
        }
        for token in &self.tokens {
            let mut best = at_start(token).map(|index| index as f32 * 0.01 - 140.);
            for (position, word) in words.iter().enumerate() {
                if let Some(score) = word_score(token, word) {
                    let score = score + position as f32 * 0.01;
                    best = Some(best.map_or(score, |b: f32| b.min(score)));
                }
            }
            total += best?;
        }
        Some(total)
    }
}

fn word_score(token: &str, word: &str) -> Option<f32> {
    if token == word {
        return Some(-200.);
    }
    if word.starts_with(token) {
        return Some((word.len() - token.len()) as f32 * 0.5 - 170.);
    }
    if token.starts_with(word) && token.len() - word.len() <= 2 {
        return Some((token.len() - word.len()) as f32 - 150.);
    }
    if let Some(index) = word.find(token) {
        return Some(index as f32 - 20.);
    }
    // A subsequence counts only while it stays tight; "gt4" should not
    // match every long id that happens to contain those letters in order.
    let needle = token.chars().collect::<Vec<_>>();
    let limit = (needle.len() + 2).max((needle.len() as f32 * 1.8).ceil() as usize);
    let (mut matched, mut first, mut last, mut run, mut score) = (0, 0, 0, 0., 0.);
    for (index, c) in word.chars().enumerate() {
        if matched < needle.len() && c == needle[matched] {
            if matched == 0 {
                first = index;
            } else if index == last + 1 {
                run += 1.;
                score -= 5. * run;
            } else {
                run = 0.;
                score += 2. * (index - last - 1) as f32;
            }
            score += index as f32 * 0.1;
            last = index;
            matched += 1;
        }
    }
    (matched == needle.len() && last + 1 - first <= limit).then_some(score - 40.)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separators_do_not_matter_across_providers() {
        let q = query("opus 5-5");
        let direct = q.score("anthropic/claude-opus-5-5").unwrap();
        let routed = q.score("openrouter/anthropic/claude-opus-5.5").unwrap();
        let harness = q.score("claude claude-opus-5-5").unwrap();
        assert!((direct - routed).abs() < 10. && (direct - harness).abs() < 10.);
        assert_eq!(q.tier("anthropic/claude-opus-5-5"), 1);
        assert_eq!(q.tier("openrouter/anthropic/claude-opus-5.5"), 1);
    }

    #[test]
    fn every_word_must_match_and_exact_words_win() {
        let q = query("opus 5-5");
        assert!(q.score("anthropic/claude-sonnet-5-5").is_none());
        assert!(q.score("anthropic/claude-opus-4-1").is_none());
        let q = query("gpt");
        assert!(q.score("openai/gpt-5").unwrap() < q.score("openai/chatgpt-5").unwrap());
        assert_eq!(query("GPT-5").tier("openai/gpt-5"), 1);
        assert_eq!(query("openai/gpt-5").tier("openai/gpt-5"), 0);
    }

    #[test]
    fn loose_subsequences_are_rejected() {
        assert!(query("sonet").score("claude-sonnet-4-6").is_some());
        assert!(query("ce").score("claude-sonnet").is_none());
    }
}
