export const Service =
  <Self, Shape>() =>
  (id: string) =>
    class {
      readonly id = id;
      shape?: Shape;
      self?: Self;
    };
