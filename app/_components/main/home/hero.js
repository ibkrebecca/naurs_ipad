"use client";

import React from "react";
import useEmblaDotButton, {
  EmblaDotButton,
} from "@/app/_components/embla_dot_btn";
import Autoplay from "embla-carousel-autoplay";
import useEmblaCarousel from "embla-carousel-react";
import { useCallback, useRef } from "react";
import logo from "@/public/logos/logo.png";
import Image from "next/image";
import { useState } from "react";
import { useEffect } from "react";
import Link from "next/link";
import capitalize from "@/app/_utils/capitalize";
import { collection, onSnapshot, orderBy, query } from "firebase/firestore";
import { db } from "@/app/_components/backend/config";

// Slides were holding for the Autoplay plugin's 4s default, which cut videos
// off about a second after they had finished buffering.
const SLIDE_DELAY_MS = 8000;

const options = { loop: true };

// stopOnInteraction: false so a tap on a dot resets the timer instead of
// killing autoplay for the rest of the session.
const autoplayOptions = { delay: SLIDE_DELAY_MS, stopOnInteraction: false };

const Hero = () => {
  const [isLoading, setIsLoading] = useState(true);
  const [slides, setSlides] = useState([]);
  const [slide, setSlide] = useState(0);

  // Videos stay mounted once their slide has been reached, so playback position
  // survives a slide change. They are still fetched lazily — nothing downloads
  // until its slide is either the active one or the next one up.
  const [visited, setVisited] = useState(() => new Set([0]));
  const videoRefs = useRef(new Map());

  const [emblaRef, embla] = useEmblaCarousel(options, [
    Autoplay(autoplayOptions),
  ]);

  useEffect(() => {
    const unsubscribe = onSnapshot(
      query(collection(db, "classes"), orderBy("createdOn", "desc")),
      (snap) => {
        setIsLoading(false);
        setSlides(snap.docs.map((doc) => doc.data()));
      }
    );

    return () => unsubscribe();

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!embla) return;

    const onUpdate = () => {
      const i = embla.selectedScrollSnap();
      setSlide(i);

      setVisited((prev) => {
        const next = (i + 1) % embla.scrollSnapList().length;
        if (prev.has(i) && prev.has(next)) return prev;
        return new Set(prev).add(i).add(next);
      });
    };

    onUpdate();
    embla.on("select", onUpdate);
    embla.on("reInit", onUpdate);

    return () => {
      embla.off("select", onUpdate);
      embla.off("reInit", onUpdate);
    };
  }, [embla]);

  useEffect(() => {
    videoRefs.current.forEach((v, i) => {
      if (!v) return;

      if (i === slide) {
        // Resumes from wherever it was paused — the element was never destroyed.
        // A rejected play() (backgrounded tab, no data yet) is not an error.
        v.play().catch(() => {});
      } else {
        v.pause();
      }
    });
  }, [slide, slides, visited]);

  const onNav = useCallback((embla) => {
    const ap = embla?.plugins()?.autoplay;
    if (!ap) return;
    const rs = ap.options.stopOnInteraction === false ? ap.reset : ap.stop;
    rs();
  }, []);

  const { index, snaps, onDotButton } = useEmblaDotButton(embla, onNav);
  const onGetSlide = (s) => slides[s];

  return (
    <section className="embla">
      {!isLoading && slides !== null && slides.length > 0 && (
        <>
          <div className="embla__viewport" ref={emblaRef}>
            <div className="embla__container">
              {slides.map((s, i) => (
                <div className="embla__slide" key={i}>
                  {/* Mounted once the slide has been reached (or is next up),
                      then kept mounted so currentTime is never lost. Mounting
                      them all up front made the home page download every class
                      video at once. */}
                  {s.video && visited.has(i) && (
                    <video
                      ref={(el) => {
                        if (el) videoRefs.current.set(i, el);
                        else videoRefs.current.delete(i);
                      }}
                      src={s.video}
                      poster={s.image}
                      // "auto", not "metadata" — metadata suppresses the
                      // buffering playback needs. The bandwidth saving comes
                      // from the visited guard above, not from preload.
                      preload="auto"
                      muted
                      loop
                      // No autoPlay: the effect above owns play/pause, so the
                      // preloaded next slide does not start playing offscreen.
                      playsInline
                      className={`embla__slide__video z-999${
                        i === slide ? "" : " is-hidden"
                      }`}
                    />
                  )}

                  <img
                    src={s.image}
                    alt={s.name}
                    className="embla__slide__image"
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="hero_header">
            <div className="hero_nav">
              <div className="embla__dots">
                {snaps.map((_, i) => (
                  <EmblaDotButton
                    key={i}
                    onClick={() => onDotButton(i)}
                    className={"embla__dot".concat(
                      i === index ? " embla__dot--selected" : ""
                    )}
                  />
                ))}
              </div>

              <Image src={logo} width={60} priority alt="logo" />
            </div>

            <div className="hero_title">
              <h1>{capitalize(onGetSlide(slide).name)}</h1>
              {onGetSlide(slide).startingPrice != null && (
                <p>Starting from {onGetSlide(slide).startingPrice} AED</p>
              )}
            </div>
          </div>

          <div className="hero_footer">
            <Link
              href={`/menu#${onGetSlide(slide).subcategory.id}`}
              className="d-flex flex-column align-items-center text-white text-center text-decoration-none"
            >
              <div>
                <div />
              </div>

              <p>
                Open <b>{onGetSlide(slide).subcategory.name.toUpperCase()}</b>{" "}
                menu
              </p>
            </Link>
          </div>
        </>
      )}
    </section>
  );
};

export default Hero;
