export class Unavailable extends Error {
  constructor() {
    super("Unavailable");
  }
}
export class SubmissionConflict extends Error {
  constructor() {
    super("Submission conflict");
  }
}
export class LimitExceeded extends Error {}
