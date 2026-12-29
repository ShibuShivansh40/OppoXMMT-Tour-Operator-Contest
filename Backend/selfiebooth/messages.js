// Participant-facing copy, exactly as approved in the content document (section 9).
// The page shows `message` as-is; `code` lets the page decide where to show it.
const { contest, formatIST, opensAtMs } = require('./config');

const MESSAGES = {
  NAME_MISSING: 'Please enter your full name.',
  INVALID_MOBILE: 'Please enter a valid 10-digit Indian mobile number.',
  OTP_INCORRECT: "That code doesn't match. Please try again.",
  OTP_EXPIRED: 'Your code has expired. Request a new code to continue.',
  OTP_REQUIRED: 'Please verify your mobile number to continue.',
  OTP_COOLDOWN: 'Please wait a few seconds before requesting another code.',
  OTP_TOO_MANY: 'Too many codes requested. Please try again in a few minutes.',
  OTP_SEND_FAILED: "We couldn't send the code. Please try again.",
  INVALID_EMAIL: 'Please enter a valid email address.',
  NO_PHOTO: 'Please upload your booth photo to enter.',
  UNSUPPORTED_IMAGE: 'Please upload a JPG, JPEG or PNG image.',
  IMAGE_TOO_LARGE: 'Your photo is too large. Please choose an image under 10 MB.',
  CHECKBOX_MISSING: 'Please confirm the required declarations to continue.',
  DUPLICATE_ENTRY: 'You have already entered from this booth. Thank you for participating!',
  INVALID_BOOTH: "We couldn't identify your booth. Please scan the QR code at the installation again.",
  UPLOAD_FAILED: "Your photo couldn't be uploaded. Please try again.",
  SUBMISSION_FAILED: "We couldn't submit your entry. Your details are still here - please try again.",
  CONTEST_CLOSED: 'Entries are now closed. Thank you for being part of the OPPO x MakeMyTrip Selfie Booth Contest.',
  CAPTION_TOO_LONG: `Please keep your story under ${contest.captionMax} characters.`,
  RATE_LIMITED: 'Too many attempts. Please wait a minute and try again.',
  PREVIEW_ONLY: 'This is a preview of the contest page. Entries are not being accepted yet.'
};

function contestNotOpenMessage() {
  return `The contest opens on ${formatIST(opensAtMs, false)}. Come back then to enter.`;
}

class SelfieError extends Error {
  constructor(code, status = 400, extra = {}) {
    super(code === 'CONTEST_NOT_OPEN' ? contestNotOpenMessage() : (MESSAGES[code] || MESSAGES.SUBMISSION_FAILED));
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

module.exports = { MESSAGES, SelfieError, contestNotOpenMessage };
