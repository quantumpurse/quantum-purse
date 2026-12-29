// Prints the name of each test to the terminal as it starts.
// Karma's own progress line shows only a count, and some tests take many
// seconds to sign, so without this there is no way to tell which test is running.

beforeEach(function () {
  console.log(`RUN  ${this.currentTest?.fullTitle()}`);
});
