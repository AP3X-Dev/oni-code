const display = document.querySelector("#display");
let expression = "";

document.querySelectorAll("button").forEach(button => {
  button.addEventListener("click", () => {
    const value = button.textContent.trim();
    if (value === "=") {
      try {
        display.textContent = String(Function(`"use strict";return (${expression})`)());
        expression = display.textContent;
      } catch {
        display.textContent = "Error";
        expression = "";
      }
      return;
    }
    expression += value;
    display.textContent = expression;
  });
});
