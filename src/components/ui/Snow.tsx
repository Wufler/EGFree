"use client";
import Snowfall from "react-snowfall";

export default function Snow() {
  return (
    <>
      {new Date().getMonth() === 11 && (
        <div className="fixed inset-0 pointer-events-none">
          <Snowfall snowflakeCount={50} />
        </div>
      )}
    </>
  );
}
