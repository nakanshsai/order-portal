// Used by the admin page and by the server, so generated passwords always look the same.
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789'; // Leaves out i, l, o, 0 and 1, which are easy to misread.

export function randomPassword(length = 8) {
  let password = '';
  while (password.length < length) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < LETTERS.length * 8) password += LETTERS[byte % LETTERS.length]; // Keeps every letter equally likely.
  }
  return password;
}
