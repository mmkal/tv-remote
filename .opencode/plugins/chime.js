/**
 * Plays a chime sound when the AI is done responding.
 * Useful for TV remote use case where you're watching the TV, not the terminal.
 */
export const ChimePlugin = async ({ $ }) => {
  return {
    event: async ({ event }) => {
      if (event.type === "session.idle") {
        // Play the Glass sound - a pleasant chime
        await $`afplay /System/Library/Sounds/Glass.aiff`;
      }
    },
  };
};
