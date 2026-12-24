// E-mail addresses are case-insensitive, so they are stored in lowercase:
// "Neha.Singh@Example.COM " is saved as "neha.singh@example.com". Attached as
// the column setter, so every create / update through the model gets it
// (forms, bulk upload, mobile app). Empty and null stay as they are.
export const lowercaseEmail = (attribute: string) =>
  function (this: any, value: unknown) {
    this.setDataValue(attribute, typeof value === "string" ? value.trim().toLowerCase() : value);
  };
