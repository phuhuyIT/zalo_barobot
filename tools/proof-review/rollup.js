/** Photo rules for proof review. The browser imports this file too. */

export const ACTION_ORDER = ['like', 'cmt', 'share'];

export const ACTION_LABEL = {
  like: 'Like',
  cmt: 'Comment',
  share: 'Share',
};

/**
 * Share counts only on the member's own profile.
 * Like and Comment count only on a screenshot of the original post.
 * A different post, or a screen that is not Facebook, proves nothing.
 */
export function imageProves(image, action) {
  if (!image || !image.is_same_post || !image.is_facebook_ui) return false;
  const profile = image.role === 'personal_profile' || image.is_personal_profile === true;
  if (action === 'share') return profile && image.has_shared === true;
  if (action === 'like') return !profile && image.has_liked === true;
  if (action === 'cmt') return !profile && image.has_commented === true;
  return false;
}

export function rollupPerson(person, required) {
  const actions = Array.isArray(required) ? required : [];
  const images = Array.isArray(person?.images) ? person.images : [];
  if (person?.override && typeof person.override === 'object') {
    const missing = actions.filter((action) => person.override[action] !== true);
    return { done: missing.length === 0, missing, source: 'override' };
  }
  if (images.length === 0) {
    return { done: false, missing: [...actions], source: 'images' };
  }
  const missing = actions.filter((action) => !images.some((image) => imageProves(image, action)));
  return { done: missing.length === 0, missing, source: 'images' };
}

export function applyRollup(data) {
  for (const dataset of data.datasets || []) {
    for (const person of dataset.people || []) {
      for (const image of person.images || []) {
        image.is_personal_profile = image.role === 'personal_profile';
      }
      const result = rollupPerson(person, dataset.required_actions);
      person.done = result.done;
      person.missing = result.missing;
      person.rollup_source = result.source;
    }
  }
  return data;
}
